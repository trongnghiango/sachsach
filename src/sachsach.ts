import { existsSync, mkdirSync, unlinkSync } from "fs";
import { join, dirname, extname, basename } from "path";
import { extractToc } from "./toc_agent";
import { anchorHeadingsLLM } from "./anchor_agent";

// ============================================================
// CONSTANTS (PIPELINE CONFIG)
// ============================================================

const TEMP_EPUB_SUFFIX = "_temp.epub";
const TEMP_RAW_MD_SUFFIX = "_raw.md";

// ============================================================
// MAIN PIPELINE
// ============================================================

async function runPipeline() {
  const args = process.argv.slice(2);
  if (args.length < 2) {
    console.log("Usage: bun src/sachsach.ts <input_file> <output_directory>");
    console.log("Supported input formats: .pdf, .epub, .md");
    process.exit(1);
  }

  const inputPath = args[0];
  const outputDir = args[1];

  if (!existsSync(inputPath)) {
    console.error(`[ERROR] Input file not found: ${inputPath}`);
    process.exit(1);
  }

  // Ensure output directory exists
  if (!existsSync(outputDir)) {
    console.log(`[PIPELINE] Creating output directory: ${outputDir}`);
    mkdirSync(outputDir, { recursive: true });
  }

  const ext = extname(inputPath).toLowerCase();
  const scriptDir = dirname(new URL(import.meta.url).pathname);
  const verifyScript = join(scriptDir, "verify_loop.ts");
  const bunBin = Bun.argv[0];
  const baseName = basename(inputPath, ext);

  let rawMdPath = inputPath;
  const tempFiles: string[] = [];

    // Phase 1: Ensure input is in markdown format and save as 01_raw_<name>.md
    console.log("\n[PIPELINE] Phase 1: Generating Raw Markdown...");
    const targetRawMd = join(outputDir, `01_raw_${baseName}.md`);
    if (ext === ".pdf" || ext === ".epub") {
      console.log(`[PIPELINE] Input format is ${ext.toUpperCase()}. Starting conversion phase...`);
      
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
        epubPath = join(outputDir, `${baseName}${TEMP_EPUB_SUFFIX}`);
        tempFiles.push(epubPath);

        console.log("[PIPELINE] Converting PDF to EPUB via Calibre (ebook-convert)...");
        try {
          const cleanEnv = { ...process.env };
          if (cleanEnv.PATH) {
            cleanEnv.PATH = cleanEnv.PATH.split(":")
              .filter((p) => !p.includes("/.venv/bin") && !p.includes("/.venv"))
              .join(":");
          }
          delete cleanEnv.VIRTUAL_ENV;
          delete cleanEnv.PYTHONPATH;

          // Call ebook-convert and ignore common plugin errors, relying on output file creation
          await Bun.$`ebook-convert ${inputPath} ${epubPath}`.env(cleanEnv).nothrow();
          
          if (!existsSync(epubPath)) {
             throw new Error(`Calibre failed to generate ${epubPath}`);
          }
        } catch (err) {
          console.error(`[ERROR] Calibre conversion failed: ${err}`);
          cleanup(tempFiles);
          process.exit(1);
        }
      }

      // Convert EPUB -> Markdown via Pandoc and save it as "01_raw_<name>.md"
      console.log(`[PIPELINE] Converting EPUB to Markdown via Pandoc -> ${targetRawMd}`);
      try {
        await Bun.$`pandoc ${epubPath} -t markdown -o ${targetRawMd}`;
      } catch (err) {
        console.error(`[ERROR] Pandoc conversion failed: ${err}`);
        cleanup(tempFiles);
        process.exit(1);
      }
      rawMdPath = targetRawMd;
    } else if (ext === ".md") {
      if (inputPath !== targetRawMd) {
        console.log(`[PIPELINE] Copying input markdown to: ${targetRawMd}`);
        await Bun.write(targetRawMd, await Bun.file(inputPath).text());
        rawMdPath = targetRawMd;
      }
    }

  // Phase 2: Run the cleaning & LLM verification loop
  console.log("\n[PIPELINE] Starting cleaning and LLM verification loop...");
  try {
    // 02_toc_<name>.json
    const step02_TocPath = join(outputDir, `02_toc_${baseName}.json`);
    if (!existsSync(step02_TocPath)) {
      console.log(`[PIPELINE] Extracting TOC to ${step02_TocPath}...`);
      await extractToc(rawMdPath, step02_TocPath);
    } else {
      console.log(`[PIPELINE] TOC already exists: ${step02_TocPath}`);
    }

    // 03_anchored_<name>.md
    const step03_AnchoredPath = join(outputDir, `03_anchored_${baseName}.md`);
    if (!existsSync(step03_AnchoredPath)) {
      console.log(`[PIPELINE] Running semantic anchoring... Source: ${rawMdPath} -> Target: ${step03_AnchoredPath}`);
      await anchorHeadingsLLM(rawMdPath, step02_TocPath, step03_AnchoredPath);
    } else {
      console.log(`[PIPELINE] Skipping semantic anchoring. Target already exists: ${step03_AnchoredPath}`);
    }

    // 04_cleaned_<name>.md
    const step04_CleanedPath = join(outputDir, `04_cleaned_${baseName}.md`);
    console.log(`[PIPELINE] Running verification loop on ${step03_AnchoredPath}... Output: ${step04_CleanedPath}`);
    await Bun.$`${bunBin} ${verifyScript} ${step03_AnchoredPath} ${step04_CleanedPath}`;
    
    console.log(`\n[PIPELINE] Pipeline executed successfully!`);
    console.log(`Step 1 (Raw Markdown):     ${rawMdPath}`);
    console.log(`Step 2 (Table of Content): ${step02_TocPath}`);
    console.log(`Step 3 (Anchored Headings): ${step03_AnchoredPath}`);
    console.log(`Step 4 (Final Clean File):  ${step04_CleanedPath}`);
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
