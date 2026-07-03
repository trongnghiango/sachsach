import { join, dirname } from "path";
import { existsSync } from "fs";
import readline from "readline";
import { generateWithRetry } from "./llm_manager";

// ============================================================
// CONSTANTS (PROMPTS & SCHEMAS)
// ============================================================

export const VERIFY_SYSTEM_PROMPT = `You are an expert AI data cleaner. Your job is to inspect three samples from a cleaned Markdown book and identify if there are any remaining conversion artifacts (garbage patterns) that need to be cleaned.

Conversion artifacts include:
- Unremoved HTML or SVG tags.
- Words or footnotes broken by bracket/parentheses layout errors (e.g., "trọng[\\\\[4\\\\]]" instead of "trọng[4]").
- Double bracket footnotes (e.g. "[[12] *,*]").
- Unescaped list item symbols or other markdown conversion glitches.
- Lỗi hiển thị font chữ tiếng Việt cổ (e.g., "ƣ" instead of "ư", "chƣơng" instead of "chương").

CRITICAL WARNING:
- NEVER output rules that target or replace newline characters globally (like replacing "\\n" or "\\r" with spaces). Doing so will destroy the document structure and break the pipeline. Newline formatting and paragraph reconstruction are handled automatically by the core engine.`;

export const VERIFY_RESPONSE_SCHEMA = {
  type: "OBJECT" as const,
  properties: {
    is_clean: { type: "BOOLEAN" as const },
    rules: {
      type: "ARRAY" as const,
      items: {
        type: "OBJECT" as const,
        properties: {
          name: { type: "STRING" as const },
          pattern: { type: "STRING" as const },
          repl: { type: "STRING" as const },
          flags: { type: "STRING" as const }
        },
        required: ["name", "pattern", "repl", "flags"]
      }
    }
  },
  required: ["is_clean", "rules"]
};

const LLM_FALLBACKS = ["deepseek", "gemini", "openai", "anthropic", "groq", "openrouter"];
const SAMPLE_LINE_SIZE = 50;
const MAX_LINE_CHAR_LENGTH = 150;
const MAX_SAMPLE_TOTAL_LENGTH = 10000;
const MAX_LOOP_ITERATIONS = 3;

// ============================================================
// HELPERS
// ============================================================

async function getSamples(filePath: string, sampleLineSize = SAMPLE_LINE_SIZE, maxLineCharLength = MAX_LINE_CHAR_LENGTH): Promise<string> {
  if (!existsSync(filePath)) {
    return "";
  }
  
  const text = await Bun.file(filePath).text();
  const rawLines = text.split("\n");
  
  // 1. Truncate long lines to prevent massive single-line tokens
  const lines = rawLines.map(line => {
    if (line.length > maxLineCharLength) {
      return line.substring(0, maxLineCharLength) + " ... [TRUNCATED LINE]";
    }
    return line;
  });
  
  const totalLines = lines.length;

  // 2. If line count is very low, slice by character index instead of line index
  if (totalLines < 15 || text.length < 3000) {
    const charLen = text.length;
    if (charLen <= 6000) {
      return text.substring(0, 6000);
    }
    const startChunk = text.substring(0, 2000);
    const midPoint = Math.floor(charLen / 2);
    const midChunk = text.substring(midPoint - 1000, midPoint + 1000);
    const endChunk = text.substring(charLen - 2000);
    return `=== START SAMPLE ===\n${startChunk}\n\n=== MIDDLE SAMPLE ===\n${midChunk}\n\n=== END SAMPLE ===\n${endChunk}`;
  }

  // 3. Normal line-based slicing
  const startSample = lines.slice(10, 10 + sampleLineSize).join("\n");
  const midPoint = Math.floor(totalLines / 2);
  const midSample = lines.slice(midPoint - Math.floor(sampleLineSize / 2), midPoint + Math.floor(sampleLineSize / 2)).join("\n");
  const endSample = lines.slice(-sampleLineSize).join("\n");

  const combined = `=== START SAMPLE ===\n${startSample}\n\n=== MIDDLE SAMPLE ===\n${midSample}\n\n=== END SAMPLE ===\n${endSample}`;
  
  // 4. Hard cap the overall character length to 10,000 characters
  if (combined.length > MAX_SAMPLE_TOTAL_LENGTH) {
    return combined.substring(0, MAX_SAMPLE_TOTAL_LENGTH) + "\n\n... [TRUNCATED OVERALL SAMPLE]";
  }
  return combined;
}

// Ask user via CLI for approval, rejection, or edit
async function askUserFeedback(rule: any): Promise<{ status: "approved" | "rejected" | "edited"; rule: any }> {
  const autoApprove = process.env.AUTO_APPROVE === "true" || !process.stdin.isTTY;
  if (autoApprove) {
    console.log(`[AUTO-APPROVE] Non-interactive environment detected. Auto-approving rule: "${rule.name}"`);
    return { status: "approved", rule };
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  return new Promise((resolve) => {
    console.log(`\n==========================================`);
    console.log(`[PROPOSED RULE] Name: ${rule.name}`);
    console.log(`Pattern: "${rule.pattern}"`);
    console.log(`Replace: "${rule.repl}"`);
    console.log(`Flags:   "${rule.flags}"`);
    console.log(`==========================================`);
    
    const ask = () => {
      rl.question("Do you approve this rule? [Y]es / [N]o / [E]edit: ", (answer) => {
        const choice = answer.trim().toUpperCase();
        if (choice === "Y" || choice === "YES" || choice === "") {
          rl.close();
          resolve({ status: "approved", rule });
        } else if (choice === "N" || choice === "NO") {
          rl.close();
          resolve({ status: "rejected", rule });
        } else if (choice === "E" || choice === "EDIT") {
          rl.question(`Enter new Pattern [default: ${rule.pattern}]: `, (newPattern) => {
            const finalPattern = newPattern.trim() || rule.pattern;
            rl.question(`Enter new Replace [default: ${rule.repl}]: `, (newRepl) => {
              const finalRepl = newRepl.trim() !== undefined ? newRepl : rule.repl;
              rl.close();
              resolve({
                status: "edited",
                rule: {
                  ...rule,
                  pattern: finalPattern,
                  repl: finalRepl
                }
              });
            });
          });
        } else {
          console.log("Invalid choice. Please choose Y, N, or E.");
          ask();
        }
      });
    };
    ask();
  });
}

// ============================================================
// MAIN LOOP
// ============================================================

async function runVerifyLoop(inputPath: string, outputPath: string, maxIterations = MAX_LOOP_ITERATIONS) {
  const bunBin = Bun.argv[0]; 
  const scriptDir = dirname(new URL(import.meta.url).pathname);
  const cleanScript = join(scriptDir, "clean_book.ts");
  const rulesPath = join(scriptDir, "../clean_rules.json");
  const memoryPath = join(scriptDir, "../memory.json");

  // Load Memory (Few-Shot Examples)
  let memoryBank = "";
  if (existsSync(memoryPath)) {
    try {
      const memoryData = await Bun.file(memoryPath).json();
      if (Array.isArray(memoryData) && memoryData.length > 0) {
        memoryBank = "\n\nHere are some examples of successfully learned rules from past operations (USE THESE AS A GUIDE FOR WRITING REGEX):\n";
        memoryData.filter(m => m.status === "approved" || m.status === "edited").forEach((m, idx) => {
          memoryBank += `\nExample ${idx + 1}:\n- Input Sample Feature: ${m.input_sample || "N/A"}\n- Name: ${m.rule_proposed.name}\n- Pattern: ${m.rule_proposed.pattern}\n- Repl: ${m.rule_proposed.repl}\n- Flags: ${m.rule_proposed.flags}\n`;
        });
      }
    } catch (e) {
      console.warn("[WARN] Could not load memory.json", e);
    }
  }

  for (let i = 1; i <= maxIterations; i++) {
    console.log(`\n--- Iteration ${i} of ${maxIterations} ---`);

    // 1. Run clean_book.ts using Bun Shell
    console.log("[INFO] Running clean_book.ts...");
    try {
      await Bun.$`${bunBin} ${cleanScript} ${inputPath} ${outputPath}`;
    } catch (err) {
      console.error(`[ERROR] clean_book.ts failed: ${err}`);
      process.exit(1);
    }

    // 2. Extract samples
    console.log("[INFO] Extracting samples from clean file...");
    const samples = await getSamples(outputPath);

    // Guardrail
    if (samples.length > MAX_SAMPLE_TOTAL_LENGTH + 1000) {
      console.error(`[ERROR] Samples payload size (${samples.length} chars) exceeds safety threshold. Aborting API request to prevent token blowup.`);
      process.exit(1);
    }

    // 3. Create Prompt
    const prompt = `${VERIFY_SYSTEM_PROMPT}
${memoryBank}

Inspect the following samples carefully:
${samples}

Determine if any general conversion artifacts remain. If they do, write general regex patterns to clean them up.
You must classify whether each issue is:
- "general": A pattern that applies to all calibre/pandoc book conversions (e.g. calibre classes, HTML blocks, broken footnotes).
- "specific": A pattern unique only to this specific book (e.g., spelling errors, custom book titles, personal notes).

For each general issue, output:
1. "name": A unique snake_case name for the rule.
2. "pattern": A Python raw regex pattern to find the garbage. (Escape backslashes properly for JSON).
3. "repl": The replacement string.
4. "flags": "re.DOTALL" if it matches across multiple lines, or "" (empty) otherwise.

Return your response ONLY in JSON format following the schema.`;

    // 4. Call LLM (DeepSeek with fallback configs)
    console.log("[INFO] Sending samples to LLM for inspection...");
    let llmData: any;
    try {
      llmData = await generateWithRetry(prompt, VERIFY_RESPONSE_SCHEMA, LLM_FALLBACKS);
    } catch (err: any) {
      console.error(`\n[ERROR] Failed to run LLM inspection: ${err.message}`);
      break;
    }

    const isClean = llmData.is_clean ?? true;
    const newRules = llmData.rules ?? [];

    if (isClean || newRules.length === 0) {
      console.log("[SUCCESS] LLM verified that the output is clean! No new general rules needed.");
      break;
    }

    console.log(`[INFO] LLM identified ${newRules.length} new general cleaning rules:`);
    for (const r of newRules) {
      console.log(`  - ${r.name}: pattern='${r.pattern}' -> repl='${r.repl}'`);
    }

    // 5. Update clean_rules.json with Human-In-The-Loop feedback
    let currentRules: any[] = [];
    if (existsSync(rulesPath)) {
      currentRules = await Bun.file(rulesPath).json();
    }
    
    let currentMemory: any[] = [];
    if (existsSync(memoryPath)) {
      try {
         currentMemory = await Bun.file(memoryPath).json();
      } catch(e) {}
    }

    let rulesAdded = 0;
    for (const nr of newRules) {
      // Validate regex pattern syntax
      try {
        new RegExp(nr.pattern);
      } catch (e: any) {
        console.warn(`[WARN] Ignoring syntactically invalid regex pattern generated by LLM for "${nr.name}": ${e.message}`);
        continue;
      }

      // Block rules that try to replace newlines globally without context (destructive to structure)
      const simplifiedPattern = nr.pattern.replace(/[*+?{}0-9,]/g, ""); // strip quantifiers
      if (simplifiedPattern === "\\n" || simplifiedPattern === "\n" || simplifiedPattern === "\\r" || simplifiedPattern === "\r") {
        console.warn(`[WARN] Ignoring destructive newline-stripping rule "${nr.name}" generated by LLM.`);
        continue;
      }

      if (!currentRules.some((cr) => cr.name === nr.name)) {
        const feedback = await askUserFeedback(nr);
        
        if (feedback.status === "approved" || feedback.status === "edited") {
           currentRules.push(feedback.rule);
           rulesAdded++;
           
           currentMemory.push({
             input_sample: `AI discovered a general artifact in the output text.`,
             rule_proposed: feedback.rule,
             status: feedback.status
           });
        } else {
           console.log(`[INFO] Rule "${nr.name}" rejected by user.`);
        }
      }
    }

    if (rulesAdded > 0) {
      await Bun.write(rulesPath, JSON.stringify(currentRules, null, 2));
      await Bun.write(memoryPath, JSON.stringify(currentMemory, null, 2));
      console.log(`[SUCCESS] Appended ${rulesAdded} new rules to clean_rules.json and memory.json.`);
    } else {
      console.log("[INFO] No new valid rules added in this iteration. Breaking loop.");
      break;
    }
  }

  console.log("\n--- Pipeline Completed ---");
  console.log(`Final output is saved at: ${outputPath}`);
}

// CLI entry point
const args = process.argv.slice(2);
if (args.length < 2) {
  console.log("Usage: bun verify_loop.ts <input.md> <output.md>");
} else {
  runVerifyLoop(args[0], args[1]).catch(console.error);
}
