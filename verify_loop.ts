import { join, dirname } from "path";
import { existsSync } from "fs";

async function getSamples(filePath: string, sampleLineSize = 50, maxLineCharLength = 150): Promise<string> {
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
  if (combined.length > 10000) {
    return combined.substring(0, 10000) + "\n\n... [TRUNCATED OVERALL SAMPLE]";
  }
  return combined;
}

async function callGeminiApi(apiKey: string, prompt: string): Promise<string | null> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
  
  const payload = {
    contents: [
      {
        parts: [
          { text: prompt }
        ]
      }
    ],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          is_clean: { type: "BOOLEAN" },
          rules: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                name: { type: "STRING" },
                pattern: { type: "STRING" },
                repl: { type: "STRING" },
                flags: { type: "STRING" }
              },
              required: ["name", "pattern", "repl", "flags"]
            }
          }
        },
        required: ["is_clean", "rules"]
      }
    }
  };

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`HTTP error! status: ${response.status}, body: ${errorText}`);
    }

    const data = await response.json() as any;
    return data.candidates[0].content.parts[0].text;
  } catch (error) {
    console.error(`\n[ERROR] Failed calling Gemini API: ${error}`);
    return null;
  }
}

async function runVerifyLoop(inputPath: string, outputPath: string, maxIterations = 3) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error("[ERROR] GEMINI_API_KEY environment variable is not set.");
    console.error("Please export it: export GEMINI_API_KEY='your-api-key'");
    process.exit(1);
  }

  const bunBin = Bun.argv[0]; // Absolute path to the running bun binary
  const scriptDir = dirname(new URL(import.meta.url).pathname);
  const cleanScript = join(scriptDir, "clean_book.ts");
  const rulesPath = join(scriptDir, "clean_rules.json");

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

    // Guardrail: Ensure samples payload is strictly small to save tokens
    if (samples.length > 11000) {
      console.error(`[ERROR] Samples payload size (${samples.length} chars) exceeds safety threshold. Aborting API request to prevent token blowup.`);
      process.exit(1);
    }

    // 3. Create Prompt
    const prompt = `You are an expert AI data cleaner. Your job is to inspect three samples from a cleaned Markdown book and identify if there are any remaining conversion artifacts (garbage patterns) that need to be cleaned.

Conversion artifacts include:
- Unremoved HTML or SVG tags.
- Words or footnotes broken by bracket/parentheses layout errors (e.g., "trọng[\\\\[4\\\\]]" instead of "trọng[4]").
- Double bracket footnotes (e.g. "[[12] *,*]").
- Unescaped list item symbols or other markdown conversion glitches.

CRITICAL WARNING:
- NEVER output rules that target or replace newline characters globally (like replacing "\n" or "\r" with spaces). Doing so will destroy the document structure and break the pipeline. Newline formatting and paragraph reconstruction are handled automatically by the core engine.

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

Return your response ONLY in JSON format:
{{
  "is_clean": true/false,
  "rules": [
    {{
      "name": "rule_name",
      "pattern": "regex_pattern",
      "repl": "replacement_string",
      "flags": "re.DOTALL" or ""
    }}
  ]
}}
Do not include markdown formatting (like \`\`\`json) in your final response.`;

    // 4. Call LLM
    console.log("[INFO] Sending samples to LLM for inspection...");
    const llmResponseText = await callGeminiApi(apiKey, prompt);
    if (!llmResponseText) {
      console.warn("[WARN] No response from Gemini API. Exiting loop.");
      break;
    }

    // 5. Parse response
    let llmData: any;
    try {
      llmData = JSON.parse(llmResponseText);
    } catch (e) {
      console.error(`[ERROR] Failed to parse JSON from LLM: ${e}`);
      console.log(`Raw response: ${llmResponseText}`);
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

    // 6. Update clean_rules.json
    let currentRules: any[] = [];
    if (existsSync(rulesPath)) {
      currentRules = await Bun.file(rulesPath).json();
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
        currentRules.push(nr);
        rulesAdded++;
      }
    }

    if (rulesAdded > 0) {
      await Bun.write(rulesPath, JSON.stringify(currentRules, null, 2));
      console.log(`[SUCCESS] Appended ${rulesAdded} new rules to clean_rules.json.`);
    } else {
      console.log("[INFO] All suggested rules already exist in clean_rules.json. Breaking loop.");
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
  runVerifyLoop(args[0], args[1]);
}
