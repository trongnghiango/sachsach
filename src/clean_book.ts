import { join, dirname } from "path";
import { existsSync } from "fs";

async function cleanFile(inputPath: string, outputPath: string) {
  const scriptDir = dirname(new URL(import.meta.url).pathname);
  const rulesPath = join(scriptDir, "../clean_rules.json");

  if (!existsSync(rulesPath)) {
    console.error(`[ERROR] Rules file not found at: ${rulesPath}`);
    process.exit(1);
  }

  // Load rules using Bun's built-in file reader
  const rules = await Bun.file(rulesPath).json();
  let content = await Bun.file(inputPath).text();

  // Normalize non-breaking spaces and trim trailing whitespaces/tabs from each line to preserve double newlines
  content = content.replace(/\u00a0/g, " ");
  content = content.replace(/[ \t]+$/gm, "");

  // Apply all modular cleaning rules
  for (const rule of rules) {
    const pattern = rule.pattern;
    const repl = rule.repl;
    const flagStr = rule.flags || "";

    // Translate Python regex flags to JavaScript regex flags
    // JS RegExp requires 'g' for global replace.
    let flags = "g";
    if (flagStr === "re.DOTALL") {
      flags = "gs";
    } else if (flagStr === "re.MULTILINE") {
      flags = "gm";
    } else if (flagStr === "re.IGNORECASE") {
      flags = "gi";
    }

    try {
      const regex = new RegExp(pattern, flags);
      const jsRepl = repl.replace(/\\([0-9]+)/g, "$$$1");
      content = content.replace(regex, jsRepl);
    } catch (e: any) {
      console.warn(`[WARN] Skipping invalid regex rule "${rule.name}": ${e.message}`);
    }
  }

  // 1. Unwrap markdown links that got split across newlines
  content = content.replace(/\[([^\]]+)\]\s*\(\s*([^)]+)\s*\)/g, (match, p1, p2) => {
    return `[${p1}](${p2.replace(/\s+/g, "")})`;
  });

  // 2. Normalize excessive blank lines (max 2 consecutive newlines)
  content = content.replace(/\n{3,}/g, "\n\n");

  // 3. Reconstruct paragraphs by merging lines that don't end with sentence-ending punctuation
  const lines = content.split("\n");
  const output: string[] = [];
  let currentParagraph: string[] = [];

  for (const line of lines) {
    const stripped = line.trim();

    // Identify if line is a Markdown structural block
    const isStructure =
      /^[#*\-|>]/.test(stripped) ||
      /^\d+\./.test(stripped) ||
      /^\[\d+\]:/.test(stripped) ||
      stripped.startsWith("---");

    if (isStructure) {
      if (currentParagraph.length > 0) {
        output.push(currentParagraph.join(" "));
        currentParagraph = [];
      }
      output.push(line);
      continue;
    }

    if (!stripped) {
      if (currentParagraph.length > 0) {
        const lastWord = currentParagraph[currentParagraph.length - 1].trim();
        // If the line ends with sentence-ending punctuation, flush it
        if (lastWord && /[.!?:\"»”)]$/.test(lastWord)) {
          output.push(currentParagraph.join(" "));
          output.push("");
          currentParagraph = [];
        }
        // If not, skip the empty line and keep accumulating (bridge across line wraps)
      } else {
        output.push("");
      }
      continue;
    }

    currentParagraph.push(stripped);

    // Flush if line ends with sentence-ending punctuation
    if (/[.!?:\"»”)]$/.test(stripped)) {
      output.push(currentParagraph.join(" "));
      currentParagraph = [];
    }
  }

  if (currentParagraph.length > 0) {
    output.push(currentParagraph.join(" "));
  }

  // Final sweep of empty lines
  let finalContent = output.join("\n");
  finalContent = finalContent.replace(/\n{3,}/g, "\n\n");

  // Write file using Bun's built-in file writer
  await Bun.write(outputPath, finalContent);
  console.log(`Successfully cleaned: ${outputPath}`);
}

// CLI entry point
const args = process.argv.slice(2);
if (args.length < 2) {
  console.log("Usage: bun clean_book.ts <input.md> <output.md>");
} else {
  cleanFile(args[0], args[1]);
}
