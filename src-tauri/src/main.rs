#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let vault_flag = args.iter().position(|a| a == "--vault").and_then(|i| args.get(i + 1)).map(PathBuf::from);
    match args.get(1).map(String::as_str) {
        Some("mcp") => mymind_lib::mcp::run(vault_flag),
        Some("--help") | Some("-h") => {
            println!("sekanote: markdown knowledge base\n\nUSAGE:\n  sekanote                 launch the app\n  sekanote mcp [--vault P] run the MCP server on stdio (for Claude & other AI clients)");
        }
        _ => mymind_lib::run(),
    }
}
