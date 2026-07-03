import { readFileSync, writeFileSync } from "fs";
import { generateWithRetry } from "./llm_manager";

// ============================================================
// CONSTANTS (PROMPTS & SCHEMAS)
// ============================================================

const TOC_SYSTEM_PROMPT = `You are an expert editor preparing to clean up a poorly formatted OCR/Converted text of a book.
Your first task is to extract the Table of Contents (ToC) or Outline of this book.

INSTRUCTIONS:
1. Scan the text below to find the explicit Table of Contents, Index, or Outline. It is usually at the very beginning or the very end of the book.
2. If there is no explicit ToC, read the summary/introduction and try to infer the main parts and chapters.
3. Return a JSON array representing the structure. 
4. The 'level' should be 1 for main parts/books, 2 for chapters, 3 for sub-chapters.
5. The 'title' MUST BE THE EXACT TEXT as it appears in the text so we can do string matching later. (e.g. "Chương 1: Kỹ năng cơ bản")`;

const TOC_SCHEMA = {
  type: "ARRAY" as const,
  description: "A chronological list of headings found in the table of contents or outline of the book.",
  items: {
    type: "OBJECT" as const,
    properties: {
      level: {
        type: "INTEGER" as const,
        description: "The heading level (1 for Part/Book, 2 for Chapter, 3 for Section, etc.)",
      },
      title: {
        type: "STRING" as const,
        description: "The exact text of the heading as it appears in the book.",
      },
    },
    required: ["level", "title"],
  },
};

const LLM_FALLBACKS = ["deepseek", "gemini", "openai", "anthropic", "groq", "openrouter"];
const MAX_CHARS = 50000;

// ============================================================
// MAIN EXPORT
// ============================================================

export async function extractToc(filePath: string, outputJsonPath = "inputs/toc.json", configsToUse = LLM_FALLBACKS): Promise<any[]> {
  console.log(`[TOC Agent] Reading book content from ${filePath}`);
  const content = readFileSync(filePath, "utf-8");
  const totalLength = content.length;
  
  let headSlice = content;
  let tailSlice = "";
  
  if (totalLength > MAX_CHARS * 2) {
      headSlice = content.slice(0, MAX_CHARS);
      tailSlice = content.slice(totalLength - MAX_CHARS);
      console.log(`[TOC Agent] Book is large. Sliced first and last ${MAX_CHARS} characters.`);
  } else {
      console.log(`[TOC Agent] Book is small enough to process entirely.`);
  }

  const promptText = `
${TOC_SYSTEM_PROMPT}

TEXT TO ANALYZE:
================
[BEGIN OF BOOK]
${headSlice}

... [CONTENT OMITTED] ...

[END OF BOOK]
${tailSlice}
`;

  console.log("[TOC Agent] Asking LLM to extract Table of Contents...");
  let toc: any[] = [];
  try {
    toc = await generateWithRetry(promptText, TOC_SCHEMA, configsToUse);
  } catch (err: any) {
    console.error(`[TOC Agent] Lỗi nghiêm trọng khi gọi LLM: ${err.message}`);
    throw err;
  }
  
  writeFileSync(outputJsonPath, JSON.stringify(toc, null, 2));
  console.log(`[TOC Agent] Extracted ${toc.length} headings. Saved to ${outputJsonPath}`);
  
  return toc;
}

// ============================================================
// CLI ENTRY
// ============================================================
const isMain = import.meta.url === `file://${process.argv[1]}` || require.main === module;
if (isMain) {
  const file = process.argv[2] || "inputs/out.md";
  const outFile = process.argv[3] || "inputs/toc.json";
  extractToc(file, outFile).catch(console.error);
}
