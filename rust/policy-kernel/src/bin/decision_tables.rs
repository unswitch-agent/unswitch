//! CLI for emitting, dumping, and diffing exhaustive decision tables.

use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::path::Path;
use std::process;

use unswitch_policy::decision_tables::{
    diff_tables, enumerate_all, render_summary_json, DecisionTable,
};

fn usage() -> ! {
    eprintln!("Usage:");
    eprintln!("  decision-tables summary");
    eprintln!("  decision-tables dump <dir>");
    eprintln!("  decision-tables diff <base_dir> <head_dir>");
    process::exit(2);
}

fn read_tables(dir: &Path) -> BTreeMap<String, DecisionTable> {
    let fail = |path: &Path, e: &dyn std::fmt::Display| -> ! {
        eprintln!("Failed to read {}: {e}", path.display());
        process::exit(1);
    };
    let entries = fs::read_dir(dir).unwrap_or_else(|e| fail(dir, &e));
    let mut tables = BTreeMap::new();
    for entry in entries {
        let path = entry.unwrap_or_else(|e| fail(dir, &e)).path();
        if path.extension().is_none_or(|ext| ext != "bin") {
            continue;
        }
        let bytes = fs::read(&path).unwrap_or_else(|e| fail(&path, &e));
        let table = DecisionTable::decode_binary(&bytes).unwrap_or_else(|e| fail(&path, &e));
        tables.insert(table.schema.name.clone(), table);
    }
    tables
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("summary") if args.len() == 1 => {
            let tables = enumerate_all();
            print!("{}", render_summary_json(&tables));
        }
        Some("dump") if args.len() == 2 => {
            let dir = Path::new(&args[1]);
            fs::create_dir_all(dir).unwrap_or_else(|e| {
                eprintln!("Failed to create {}: {e}", dir.display());
                process::exit(1);
            });
            for table in enumerate_all() {
                let path = dir.join(format!("{}.bin", table.schema.name));
                fs::write(&path, table.encode_binary()).unwrap_or_else(|e| {
                    eprintln!("Failed to write {}: {e}", path.display());
                    process::exit(1);
                });
            }
        }
        Some("diff") if args.len() == 3 => {
            let base_dir = Path::new(&args[1]);
            let head_dir = Path::new(&args[2]);
            let mut out = String::from("## Policy kernel decision-table diff\n\n");
            let base_tables = read_tables(base_dir);
            let head_tables = read_tables(head_dir);
            let names: BTreeSet<&String> = base_tables.keys().chain(head_tables.keys()).collect();
            let sections: Vec<String> = names
                .into_iter()
                .map(|name| match (base_tables.get(name), head_tables.get(name)) {
                    (Some(base), Some(head)) => diff_tables(base, head),
                    (None, Some(head)) => format!(
                        "### Core `{name}`\nNew table with {} inputs (`{}`).\n",
                        head.schema.total_inputs(),
                        head.sha256
                    ),
                    _ => format!("### Core `{name}`\nTable removed.\n"),
                })
                .collect();
            out.push_str(&sections.join("\n"));
            print!("{out}");
        }
        _ => usage(),
    }
}
