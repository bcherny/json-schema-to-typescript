use jstt::{compile, Opts};
use std::io::Write;

fn main() {
    // (a schema can be nested as deep as its author likes)
    std::thread::Builder::new().stack_size(1 << 30).spawn(run).unwrap().join().unwrap();
}

/// `jstt [flags] input.json > output.d.ts`, or `jstt [flags] -o folder a.json b.json…`
fn run() {
    let options = || {
        let mut opts = Opts::default();
        for flag in std::env::args().skip(1) {
            match &*flag {
                "--unreachableDefinitions" => opts.unreachable_definitions = true,
                "--no-additionalProperties" => opts.additional_properties = false,
                "--inferStringEnumKeysFromValues" => opts.infer_string_enum_keys = true,
                "--strictIndexSignatures" => opts.strict_index_signatures = true,
                "--no-unknownAny" => opts.unknown_any = false,
                _ => {}
            }
        }
        opts
    };
    let mut args = std::env::args().skip(1).filter(|it| !it.starts_with("--")).peekable();
    let folder = args.next_if(|it| it == "-o").and_then(|it| args.next());
    let files: Vec<String> = args.collect();
    let work = |file: &String| {
        let text = std::fs::read_to_string(file).unwrap();
        let name = file.strip_suffix(".json").unwrap_or(file);
        let path = std::fs::canonicalize(file).unwrap();
        let result = compile(&text, name, &format!("file://{}", path.display()), true, options());
        match (&folder, result) {
            (None, Ok(result)) => std::io::stdout().write_all(result.as_bytes()).unwrap(),
            (None, Err(error)) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
            (Some(folder), result) => {
                let base = name.rsplit('/').next().unwrap();
                match result {
                    Ok(result) => std::fs::write(format!("{folder}/{base}.d.ts"), result).unwrap(),
                    Err(error) => std::fs::write(format!("{folder}/{base}.error"), error).unwrap(),
                }
            }
        }
    };
    std::panic::set_hook(Box::new(|info| eprintln!("{info}")));
    let threads: usize = std::env::var("THREADS").ok().and_then(|it| it.parse().ok()).unwrap_or(1);
    if threads == 1 || files.len() < 2 {
        files.iter().for_each(work);
    } else {
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..threads {
                let _ = std::thread::Builder::new().stack_size(1 << 30).spawn_scoped(scope, || {
                    while let Some(file) = files.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) {
                        work(file);
                    }
                });
            }
        });
    }
    // (faster than to free the arena)
    std::process::exit(0);
}
