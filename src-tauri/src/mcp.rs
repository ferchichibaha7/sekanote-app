//! Minimal MCP (Model Context Protocol) server over stdio.
//! Run `sekanote mcp [--vault PATH]` and register it in Claude Desktop / Claude Code / any MCP client.

use crate::config::{self, CONVENTIONS};
use crate::vault::{ensure_md, Vault};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;

fn tool_defs() -> Value {
    json!([
        {
            "name": "vault_conventions",
            "description": "Read the formatting conventions for this vault (frontmatter, tags, links, mermaid diagrams, chart blocks, callouts). Call this once before writing notes.",
            "inputSchema": {"type": "object", "properties": {}}
        },
        {
            "name": "list_notes",
            "description": "List notes in the vault with title, tags and modified time. Optionally filter by folder prefix or tag.",
            "inputSchema": {"type": "object", "properties": {
                "folder": {"type": "string", "description": "Folder prefix, e.g. 'Projects/sekanote'"},
                "tag": {"type": "string", "description": "Only notes with this tag"},
                "limit": {"type": "integer", "default": 200}
            }}
        },
        {
            "name": "list_folders",
            "description": "List all folders in the vault as nested paths (e.g. 'Projects/2027/Q1') with how many notes each contains (including subfolders). Empty folders are listed too.",
            "inputSchema": {"type": "object", "properties": {
                "under": {"type": "string", "description": "Only folders inside this folder, e.g. 'Projects'"}
            }}
        },
        {
            "name": "create_folder",
            "description": "Create a folder, including all missing parent folders (e.g. 'Projects/2027/Q1'). Succeeds if it already exists. Notes can also be created directly in nested folders with write_note.",
            "inputSchema": {"type": "object", "properties": {
                "path": {"type": "string", "description": "Vault-relative folder path"}
            }, "required": ["path"]}
        },
        {
            "name": "list_tags",
            "description": "List all tags with how many notes use each.",
            "inputSchema": {"type": "object", "properties": {}}
        },
        {
            "name": "read_note",
            "description": "Read a note's full markdown by vault-relative path (e.g. 'Research/AI/Agents.md'), or by note name.",
            "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}
        },
        {
            "name": "write_note",
            "description": "Create or overwrite a markdown note. Parent folders are created. Include YAML frontmatter with title, tags, source, summary. Fails if the note exists unless overwrite=true.",
            "inputSchema": {"type": "object", "properties": {
                "path": {"type": "string", "description": "Vault-relative path, '.md' optional, e.g. 'Research/AI/Agents'"},
                "content": {"type": "string", "description": "Full markdown content"},
                "overwrite": {"type": "boolean", "default": false}
            }, "required": ["path", "content"]}
        },
        {
            "name": "append_to_note",
            "description": "Append markdown to the end of an existing note (creates it if missing). Good for logs, journals and adding updates without rewriting.",
            "inputSchema": {"type": "object", "properties": {
                "path": {"type": "string"},
                "content": {"type": "string"}
            }, "required": ["path", "content"]}
        },
        {
            "name": "search_notes",
            "description": "Full-text search ranked by relevance. Supports 'tag:name', 'path:folder' and \"quoted phrases\".",
            "inputSchema": {"type": "object", "properties": {
                "query": {"type": "string"},
                "limit": {"type": "integer", "default": 20}
            }, "required": ["query"]}
        },
        {
            "name": "get_backlinks",
            "description": "List notes that link to the given note.",
            "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}
        },
        {
            "name": "move_note",
            "description": "Rename or move a note or a folder (with everything inside). If 'to' is an existing folder or ends with '/', the item is moved into it keeping its name; missing folders are created. [[Wiki links]] and path links pointing to it are updated automatically.",
            "inputSchema": {"type": "object", "properties": {
                "from": {"type": "string", "description": "Note path/name or folder path"},
                "to": {"type": "string", "description": "New path, or a destination folder ('Archive/2027/')"}
            }, "required": ["from", "to"]}
        },
        {
            "name": "list_ink",
            "description": "List notes that have handwriting/drawings/highlights made with a pen in the app (stored as '<note>.ink.json' next to the note), with counts and last-modified time.",
            "inputSchema": {"type": "object", "properties": {}}
        },
        {
            "name": "read_ink",
            "description": "Read a note's handwriting. Returns regions (handwriting, drawing, highlight, text box), each with the note text it is written on/next to (block text and heading path). Handwriting and drawings come with a PNG image (black ink on white) so you can read them; highlights come as the highlighted text. Use this when the user asks what they wrote, or to transcribe handwriting.",
            "inputSchema": {"type": "object", "properties": {
                "path": {"type": "string", "description": "The note (e.g. 'Journal/Today.md'); its '.ink.json' path also works"}
            }, "required": ["path"]}
        },
        {
            "name": "ink_to_text",
            "description": "Turn one handwriting region (from read_ink) into markdown text in the note: the text is inserted right after the block the ink is anchored to (or replaces that block with mode='replace'), and the strokes are removed (default 'insert_and_remove') or kept ('insert_keep'). Both files are updated together and a history snapshot is taken. Write the transcription as clean markdown; keep the user's wording.",
            "inputSchema": {"type": "object", "properties": {
                "path": {"type": "string", "description": "The note"},
                "region_id": {"type": "string", "description": "region_id from read_ink, e.g. 'ink-lq3x0a1b'"},
                "text": {"type": "string", "description": "The transcribed text (markdown). For a text-box region it may be empty to use the box's own text."},
                "mode": {"type": "string", "enum": ["insert_and_remove", "insert_keep", "replace"], "default": "insert_and_remove"}
            }, "required": ["path", "region_id", "text"]}
        }
    ])
}

fn s<'a>(args: &'a Value, k: &str) -> Result<&'a str, String> {
    args.get(k).and_then(|v| v.as_str()).ok_or_else(|| format!("missing argument '{k}'"))
}

fn lookup(v: &Vault, p: &str) -> String {
    let md = ensure_md(p.trim_start_matches('/'));
    if v.notes.contains_key(&md) {
        md
    } else {
        v.resolve(p, None).unwrap_or(md)
    }
}

/// A note path from a tool argument that may also name its `.ink.json` sidecar.
fn ink_note(v: &Vault, p: &str) -> String {
    let p = p.trim().trim_start_matches('/');
    if p.to_lowercase().ends_with(crate::ink::SUFFIX) {
        return crate::ink::note_for(p);
    }
    lookup(v, p)
}

/// Tools that answer with more than one text block (e.g. images).
fn call_tool_content(root: &PathBuf, name: &str, args: &Value) -> Option<Result<Vec<Value>, String>> {
    match name {
        "read_ink" => Some((|| {
            let v = Vault::open(root.clone()).map_err(|e| e.to_string())?;
            let note = ink_note(&v, s(args, "path")?);
            crate::ink::read(&v.root, &note).map_err(|e| e.to_string())
        })()),
        _ => None,
    }
}

fn call_tool(root: &PathBuf, name: &str, args: &Value) -> Result<String, String> {
    let mut v = Vault::open(root.clone()).map_err(|e| e.to_string())?;
    let e = |x: anyhow::Error| x.to_string();
    match name {
        "vault_conventions" => Ok(CONVENTIONS.to_string()),
        "list_notes" => {
            let folder = args.get("folder").and_then(|x| x.as_str()).unwrap_or("").trim_matches('/').to_string();
            let tag = args.get("tag").and_then(|x| x.as_str()).map(|t| t.trim_start_matches('#').to_lowercase());
            let limit = args.get("limit").and_then(|x| x.as_u64()).unwrap_or(200) as usize;
            let mut notes: Vec<_> = v
                .index()
                .into_iter()
                .filter(|n| folder.is_empty() || n.path.starts_with(&format!("{folder}/")))
                .filter(|n| tag.as_ref().map(|t| n.tags.contains(t)).unwrap_or(true))
                .collect();
            notes.sort_by(|a, b| b.mtime.cmp(&a.mtime));
            notes.truncate(limit);
            let out: Vec<_> = notes
                .iter()
                .map(|n| json!({"path": n.path, "title": n.title, "tags": n.tags, "modified": chrono::DateTime::from_timestamp_millis(n.mtime).map(|d| d.to_rfc3339())}))
                .collect();
            Ok(serde_json::to_string_pretty(&out).unwrap())
        }
        "list_folders" => {
            let under = args.get("under").and_then(|x| x.as_str()).unwrap_or("").trim_matches('/').to_string();
            let out: Vec<String> = v
                .folders()
                .into_iter()
                .filter(|f| under.is_empty() || f.starts_with(&format!("{under}/")))
                .map(|f| {
                    let n = v.count_notes_under(&f);
                    format!("{f}/ ({n} note{})", if n == 1 { "" } else { "s" })
                })
                .collect();
            Ok(if out.is_empty() { "No folders.".into() } else { out.join("\n") })
        }
        "create_folder" => {
            let p = s(args, "path")?.trim().trim_matches('/').to_string();
            if p.is_empty() {
                return Err("empty folder path".into());
            }
            if p.split('/').any(|c| c.trim().is_empty() || c.starts_with('.')) {
                return Err(format!("invalid folder path '{p}'"));
            }
            let existed = v.abs(&p).map_err(e)?.is_dir();
            v.create_folder(&p).map_err(e)?;
            Ok(if existed { format!("Folder {p}/ already exists") } else { format!("Created folder {p}/") })
        }
        "list_tags" => Ok(v.tags().iter().map(|t| format!("#{} ({})", t.tag, t.count)).collect::<Vec<_>>().join("\n")),
        "read_note" => {
            let p = lookup(&v, s(args, "path")?);
            v.read(&p).map(|c| format!("<!-- path: {p} -->\n{c}")).map_err(e)
        }
        "write_note" => {
            let p = ensure_md(s(args, "path")?.trim_start_matches('/'));
            let overwrite = args.get("overwrite").and_then(|x| x.as_bool()).unwrap_or(false);
            if !overwrite && v.abs(&p).map_err(e)?.exists() {
                return Err(format!("{p} already exists. Use overwrite=true or append_to_note."));
            }
            crate::history::snapshot_existing(&v.root, &p, "ai");
            v.write(&p, s(args, "content")?).map_err(e)?;
            Ok(format!("Saved {p}"))
        }
        "append_to_note" => {
            let p = lookup(&v, s(args, "path")?);
            let existing = v.read(&p).unwrap_or_default();
            let _ = crate::history::snapshot(&v.root, &p, &existing, "ai");
            let sep = if existing.is_empty() || existing.ends_with("\n\n") {
                ""
            } else if existing.ends_with('\n') {
                "\n"
            } else {
                "\n\n"
            };
            v.write(&p, &format!("{existing}{sep}{}\n", s(args, "content")?.trim_end())).map_err(e)?;
            Ok(format!("Appended to {p}"))
        }
        "search_notes" => {
            let limit = args.get("limit").and_then(|x| x.as_u64()).unwrap_or(20) as usize;
            let hits = v.search(s(args, "query")?, limit);
            if hits.is_empty() {
                return Ok("No matches.".into());
            }
            Ok(hits.iter().map(|h| format!("- {} ({})\n  {}", h.title, h.path, h.snippet)).collect::<Vec<_>>().join("\n"))
        }
        "get_backlinks" => {
            let p = lookup(&v, s(args, "path")?);
            let b = v.backlinks(&p);
            Ok(if b.is_empty() { "No backlinks.".into() } else { b.iter().map(|b| format!("- {} ({})", b.title, b.path)).collect::<Vec<_>>().join("\n") })
        }
        "move_note" => {
            let from = s(args, "from")?.trim().trim_matches('/');
            let from_p = if v.abs(from).map_err(e)?.is_dir() { from.to_string() } else { lookup(&v, from) };
            let to_raw = s(args, "to")?.trim().trim_start_matches('/');
            let into_dir = to_raw.is_empty() || to_raw.ends_with('/') || v.abs(to_raw).map_err(e)?.is_dir();
            let to = to_raw.trim_end_matches('/');
            let to_p = if into_dir {
                let name = std::path::Path::new(&from_p).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                if to.is_empty() { name } else { format!("{to}/{name}") }
            } else if from_p.ends_with(".md") {
                ensure_md(to)
            } else {
                to.to_string()
            };
            let n = v.rename(&from_p, &to_p).map_err(e)?;
            // Handwriting travels with its note.
            if from_p.ends_with(".md") {
                let (a, b) = (crate::ink::sidecar_for(&from_p), crate::ink::sidecar_for(&to_p));
                if let (Ok(a), Ok(b)) = (v.abs(&a), v.abs(&b)) {
                    if a.exists() && !b.exists() {
                        let _ = std::fs::rename(a, b);
                    }
                }
            }
            Ok(format!("Moved {from_p} -> {to_p}; updated links in {n} notes"))
        }
        "list_ink" => {
            let all = crate::ink::list(&v.root);
            if all.is_empty() {
                return Ok("No notes have handwriting yet.".into());
            }
            let out: Vec<_> = all
                .iter()
                .map(|i| {
                    json!({"note": i.note, "ink_file": i.sidecar, "note_exists": i.note_exists, "pen_strokes": i.strokes, "highlights": i.highlights,
                           "text_boxes": i.texts, "shapes": i.shapes, "format_version": i.version, "modified": i.modified})
                })
                .collect();
            Ok(serde_json::to_string_pretty(&out).unwrap())
        }
        "ink_to_text" => {
            let note = ink_note(&v, s(args, "path")?);
            let mode = crate::ink::ToTextMode::parse(args.get("mode").and_then(|x| x.as_str())).map_err(e)?;
            let text = args.get("text").and_then(|x| x.as_str()).unwrap_or("");
            crate::ink::apply_to_text(&v.root, &note, s(args, "region_id")?, text, mode).map_err(e)
        }
        _ => Err(format!("unknown tool {name}")),
    }
}

pub fn run(vault: Option<PathBuf>) {
    let root = config::resolve_vault(vault);
    let _ = config::seed_vault(&root);
    let stdin = io::stdin();
    let mut out = io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            let _ = writeln!(out, "{}", json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse error"}}));
            continue;
        };
        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
        let Some(id) = id else { continue }; // notifications need no reply
        let result: Result<Value, (i64, String)> = match method {
            "initialize" => {
                let pv = msg.pointer("/params/protocolVersion").and_then(|v| v.as_str()).unwrap_or("2025-06-18");
                Ok(json!({
                    "protocolVersion": pv,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "sekanote", "version": env!("CARGO_PKG_VERSION")},
                    "instructions": format!("This server manages a markdown knowledge vault at {}. Call vault_conventions before writing notes. Organize notes in nested folders (list_folders, create_folder, write_note with a folder path, move_note). Notes can carry pen handwriting, drawings and highlights (list_ink, read_ink; ink_to_text turns handwriting into text).", root.display())
                }))
            }
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({"tools": tool_defs()})),
            "tools/call" => {
                let name = msg.pointer("/params/name").and_then(|v| v.as_str()).unwrap_or("");
                let args = msg.pointer("/params/arguments").cloned().unwrap_or(json!({}));
                let res = call_tool_content(&root, name, &args).unwrap_or_else(|| call_tool(&root, name, &args).map(|text| vec![json!({"type": "text", "text": text})]));
                Ok(match res {
                    Ok(content) => json!({"content": content}),
                    Err(err) => json!({"content": [{"type": "text", "text": err}], "isError": true}),
                })
            }
            "resources/list" => Ok(json!({"resources": []})),
            "prompts/list" => Ok(json!({"prompts": []})),
            _ => Err((-32601, format!("method not found: {method}"))),
        };
        let resp = match result {
            Ok(r) => json!({"jsonrpc": "2.0", "id": id, "result": r}),
            Err((code, m)) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": m}}),
        };
        let _ = writeln!(out, "{resp}");
        let _ = out.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_tools() {
        let root = std::env::temp_dir().join(format!("mymind-mcp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let call = |name: &str, args: Value| call_tool(&root, name, &args);
        assert!(call("create_folder", json!({"path": "Projects/2027/Q1"})).unwrap().starts_with("Created"));
        assert!(call("create_folder", json!({"path": "Projects/2027/Q1/"})).unwrap().contains("already exists"));
        assert!(call("create_folder", json!({"path": "../x"})).is_err());
        call("write_note", json!({"path": "Research/AI/Agents", "content": "# Agents\nsee [[Projects/2027/Q1/Plan]]"})).unwrap();
        call("write_note", json!({"path": "Projects/2027/Q1/Plan", "content": "# Plan"})).unwrap();
        let list = call("list_folders", json!({})).unwrap();
        assert!(list.contains("Projects/2027/Q1/ (1 note)"), "{list}");
        assert!(list.contains("Research/AI/ (1 note)"), "{list}");
        // Move a note into an existing folder (keeps its name), then a folder into a new folder.
        call("create_folder", json!({"path": "Archive"})).unwrap();
        let m = call("move_note", json!({"from": "Research/AI/Agents.md", "to": "Archive"})).unwrap();
        assert!(m.contains("-> Archive/Agents.md"), "{m}");
        let m = call("move_note", json!({"from": "Projects/2027", "to": "Archive/Old/"})).unwrap();
        assert!(m.contains("-> Archive/Old/2027"), "{m}");
        let agents = call("read_note", json!({"path": "Archive/Agents.md"})).unwrap();
        assert!(agents.contains("[[Archive/Old/2027/Q1/Plan]]"), "{agents}");
        let list = call("list_folders", json!({"under": "Archive"})).unwrap();
        assert!(list.contains("Archive/Old/2027/Q1/ (1 note)"), "{list}");
        assert!(!list.contains("Research"), "{list}");
        let _ = std::fs::remove_dir_all(&root);
    }
}
