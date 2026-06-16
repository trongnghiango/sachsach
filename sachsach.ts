import { existsSync, unlinkSync } from "fs";
import { join, dirname, extname, basename } from "path";

async function runPipeline() {
  const args = process.argv.slice(2);
  if (args.length < 2) {
    console.log("Usage: bun cleaner/sachsach.ts <input_file> <output.md>");
    console.log("Supported input formats: .pdf, .epub, .md");
    process.exit(1);
  }

  const inputPath = args[0];
  const outputPath = args[1];

  if (!existsSync(inputPath)) {
    console.error(`[ERROR] Input file not found: ${inputPath}`);
    process.exit(1);
  }

  const ext = extname(inputPath).toLowerCase();
  const scriptDir = dirname(new URL(import.meta.url).pathname);
  const verifyScript = join(scriptDir, "verify_loop.ts");
  const bunBin = Bun.argv[0];

  let rawMdPath = inputPath;
  const tempFiles: string[] = [];

  // Phase 1: Convert to Markdown if input is PDF or EPUB
  if (ext === ".pdf" || ext === ".epub") {
    console.log(`\n[PIPELINE] Input format is ${ext.toUpperCase()}. Starting conversion phase...`);

    // Check system dependencies
    const hasCalibre = await Bun.$`which ebook-convert`.quiet().then(() => true).catch(() => false);
    const hasPandoc = await Bun.$`which pandoc`.quiet().then(() => true).catch(() => false);

    if (!hasPandoc) {
      console.error("[ERROR] 'pandoc' is required to convert files. Please install it: sudo pacman -S pandoc");
      process.exit(1);
    }

    let epubPath = inputPath;

    // Convert PDF -> EPUB via Calibre first (for best reflow heuristics)
    if (ext === ".pdf") {
      if (!hasCalibre) {
        console.error("[ERROR] 'calibre' (ebook-convert) is required to convert PDF. Please install it: sudo pacman -S calibre");
        process.exit(1);
      }
      epubPath = join(dirname(outputPath), `${basename(inputPath, ".pdf")}_temp.epub`);
      tempFiles.push(epubPath);

      console.log("[PIPELINE] Converting PDF to EPUB via Calibre (ebook-convert)...");
      try {
        // Strip virtualenv environment variables to prevent Calibre from failing on missing packages
        const cleanEnv = { ...process.env };
        if (cleanEnv.PATH) {
          cleanEnv.PATH = cleanEnv.PATH.split(":")
            .filter((p) => !p.includes("/.venv/bin") && !p.includes("/.venv"))
            .join(":");
        }
        delete cleanEnv.VIRTUAL_ENV;
        delete cleanEnv.PYTHONPATH;

        await Bun.$`ebook-convert ${inputPath} ${epubPath}`.env(cleanEnv);
      } catch (err) {
        console.error(`[ERROR] Calibre conversion failed: ${err}`);
        cleanup(tempFiles);
        process.exit(1);
      }
    }

    // Convert EPUB -> Markdown via Pandoc
    rawMdPath = join(dirname(outputPath), `${basename(inputPath, ext)}_raw.md`);
    tempFiles.push(rawMdPath);

    console.log("[PIPELINE] Converting EPUB to Markdown via Pandoc...");
    try {
      await Bun.$`pandoc ${epubPath} -t markdown -o ${rawMdPath}`;
    } catch (err) {
      console.error(`[ERROR] Pandoc conversion failed: ${err}`);
      cleanup(tempFiles);
      process.exit(1);
    }
  }

  // Phase 2: Run the cleaning & LLM verification loop
  console.log("\n[PIPELINE] Starting cleaning and LLM verification loop...");
  try {
    // Run verify_loop.ts which handles clean_book.ts and LLM requests
    await Bun.$`${bunBin} ${verifyScript} ${rawMdPath} ${outputPath}`;
    console.log("\n[PIPELINE] Pipeline executed successfully!");
  } catch (err) {
    console.error(`\n[ERROR] Pipeline failed during verification loop: ${err}`);
  } finally {
    // Phase 3: Cleanup temporary files
    cleanup(tempFiles);
  }
}

function cleanup(files: string[]) {
  if (files.length > 0) {
    console.log("[PIPELINE] Cleaning up temporary files...");
    for (const file of files) {
      if (existsSync(file)) {
        try {
          unlinkSync(file);
        } catch (e) {
          console.warn(`[WARN] Failed to delete temporary file ${file}: ${e}`);
        }
      }
    }
  }
}

runPipeline();
