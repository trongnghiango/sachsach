import { readFileSync, writeFileSync } from "fs";
import { generateWithRetry } from "./llm_manager";

// ============================================================
// CONSTANTS
// ============================================================

/** Thứ tự ưu tiên fallback của các LLM configs */
const LLM_FALLBACKS = ["deepseek", "gemini", "openai", "anthropic", "groq", "openrouter"];

/** Số dòng mỗi chunk gửi cho LLM */
const CHUNK_SIZE = 800;

/** Số heading tối đa gửi cho LLM trong 1 lần */
const TARGETS_PER_CHUNK = 20;

/** Delay giữa các request LLM (ms) */
const REQUEST_DELAY_MS = 2500;

/** Step nhảy khi không tìm thấy heading nào */
const CHUNK_STEP_RATIO = 0.8;

// --- PROMPTS ---
const ANCHOR_PROMPT_TEMPLATE = `
You are an expert text recovery agent. We have an OCR-corrupted Markdown book.
Below is a chunk of text, where each line is prefixed with its line number like [L0], [L1], [L2], etc.
We also provide a list of Target Headings that we expect to find in this section of the book.

Your task is to locate the exact line in the text chunk that semantically corresponds to each Target Heading.
Note on OCR issues:
- Headings might be split across multiple consecutive lines (e.g. "ĐẮC NHÂN" on [L5] and "TÂM" on [L7]). If so, return the line index of the FIRST part/line where the heading starts.
- Headings might contain garbage characters, page numbers, or Calibre markers (like {#index_split_...).
- The casing or punctuation might differ slightly. Use semantic understanding to match them.
- Be careful with very short section numbers like "I", "II" in Phụ Lục. Only match them if they act as a standalone title block or start a major section.

TARGET HEADINGS TO FIND:
{target_headings}

TEXT CHUNK:
================
{numbered_chunk}
================

Return a JSON array of objects representing matched headings.
If a heading is NOT found in this chunk, do not include it or set matchedLineIndex to -1.
`;

// --- SCHEMAS ---
const ANCHOR_RESPONSE_SCHEMA = {
  type: "ARRAY" as const,
  description: "Danh sách các tiêu đề tìm thấy trong chunk cùng với chỉ số dòng tương ứng.",
  items: {
    type: "OBJECT" as const,
    properties: {
      title: { type: "STRING" as const, description: "Tiêu đề chính xác lấy từ danh sách TARGET HEADINGS" },
      matchedLineIndex: { type: "INTEGER" as const, description: "Chỉ số dòng cục bộ (số nằm trong [L...]) nơi bắt đầu tiêu đề, hoặc -1 nếu không tìm thấy" },
      confidence: { type: "STRING" as const, description: "HIGH, MEDIUM, hoặc LOW" }
    },
    required: ["title", "matchedLineIndex", "confidence"]
  }
};

// ============================================================
// INTERFACES
// ============================================================

interface TocItem {
  level: number;
  title: string;
}

interface AnchorResult {
  title: string;
  matchedLineIndex: number;
  confidence: "HIGH" | "MEDIUM" | "LOW" | "NOT_FOUND";
}

// ============================================================
// HELPERS
// ============================================================

/** Merge consecutive empty lines into max 2 */
function normalizeEmptyLines(text: string): string {
  return text.replace(/\n{3,}/g, "\n\n");
}

// ============================================================
// MAIN EXPORT
// ============================================================

export async function anchorHeadingsLLM(
  inputMd: string,
  tocJsonPath: string,
  outputMd: string,
  configsToUse: string[] = LLM_FALLBACKS
) {
  console.log(`[Anchor Agent] Reading content from ${inputMd}`);
  const content = readFileSync(inputMd, "utf-8");
  const lines = content.split("\n");

  console.log(`[Anchor Agent] Reading ToC from ${tocJsonPath}`);
  const toc: TocItem[] = JSON.parse(readFileSync(tocJsonPath, "utf-8"));

  const anchoredLines = [...lines];
  let remainingToc = [...toc];
  const anchoredIndices = new Set<number>();

  console.log(`[Anchor Agent] Bắt đầu Semantic Anchoring cho ${toc.length} tiêu đề...`);

  let currentStart = 0;
  let iteration = 0;

  while (currentStart < lines.length && remainingToc.length > 0) {
    iteration++;
    const chunkEnd = Math.min(currentStart + CHUNK_SIZE, lines.length);
    const chunkLines = lines.slice(currentStart, chunkEnd);

    // Đánh số dòng cục bộ trong chunk [Lxxx]
    const numberedChunk = chunkLines
      .map((line, idx) => `[L${idx}] ${line}`)
      .join("\n");

    // Lấy tập hợp tiêu đề kế tiếp cần tìm
    const currentTargets = remainingToc.slice(0, TARGETS_PER_CHUNK);

    console.log(`\n--- VÒNG LẶP ${iteration} ---`);
    console.log(`[Anchor Agent] Đang xử lý dòng thực tế từ ${currentStart} đến ${chunkEnd - 1} (${chunkLines.length} dòng).`);
    console.log(`[Anchor Agent] Cần tìm ${currentTargets.length} tiêu đề:`);
    currentTargets.forEach((t, i) => console.log(`  ${i + 1}. [Cấp ${t.level}] "${t.title}"`));

    const promptText = ANCHOR_PROMPT_TEMPLATE
      .replace("{target_headings}", currentTargets.map(t => `- "${t.title}"`).join("\n"))
      .replace("{numbered_chunk}", numberedChunk);

    let results: AnchorResult[] = [];
    try {
      results = await generateWithRetry(promptText, ANCHOR_RESPONSE_SCHEMA, configsToUse);
    } catch (err: any) {
      console.error(`[Anchor Agent] Lỗi nghiêm trọng khi gọi LLM ở vòng ${iteration}: ${err.message}`);
      currentStart += Math.round(CHUNK_SIZE * CHUNK_STEP_RATIO);
      continue;
    }

    let maxMatchedGlobalIndexInThisChunk = -1;
    let foundCount = 0;

    results.sort((a, b) => a.matchedLineIndex - b.matchedLineIndex);

    for (const res of results) {
      if (res.matchedLineIndex === -1 || res.confidence === "NOT_FOUND") continue;

      const globalIndex = currentStart + res.matchedLineIndex;
      if (globalIndex >= lines.length) continue;
      if (anchoredIndices.has(globalIndex)) continue;

      const tocItemIndex = remainingToc.findIndex(t => t.title === res.title);
      if (tocItemIndex === -1) continue;

      const tocItem = remainingToc[tocItemIndex];
      const markdownPrefix = "#".repeat(tocItem.level);

      anchoredLines[globalIndex] = `\n${markdownPrefix} ${tocItem.title}\n`;
      anchoredIndices.add(globalIndex);

      console.log(`[Anchor Agent] -> ĐÃ TÌM THẤY: "${tocItem.title}" tại dòng thực tế ${globalIndex} (Độ tin cậy: ${res.confidence})`);
      foundCount++;

      if (globalIndex > maxMatchedGlobalIndexInThisChunk) {
        maxMatchedGlobalIndexInThisChunk = globalIndex;
      }

      remainingToc.splice(tocItemIndex, 1);

      // Dọn dẹp dòng kế tiếp nếu nó là phần tiếp theo của tiêu đề bị cắt xuống dòng
      if (
        globalIndex + 1 < anchoredLines.length &&
        !anchoredLines[globalIndex + 1].startsWith("#") &&
        anchoredLines[globalIndex + 1].trim().length > 0
      ) {
        const nextLineLower = anchoredLines[globalIndex + 1].toLowerCase();
        const titleWords = tocItem.title.toLowerCase().split(/\s+/);
        const containsTitleWord = titleWords.some(word => word.length > 2 && nextLineLower.includes(word));
        if (containsTitleWord || anchoredLines[globalIndex + 1].length < 20) {
          anchoredLines[globalIndex + 1] = "";
        }
      }
    }

    console.log(`[Anchor Agent] Kết thúc vòng lặp ${iteration}. Tìm được thêm ${foundCount} tiêu đề.`);

    if (maxMatchedGlobalIndexInThisChunk !== -1) {
      currentStart = Math.max(currentStart + 100, maxMatchedGlobalIndexInThisChunk - 30);
    } else {
      currentStart += Math.round(CHUNK_SIZE * CHUNK_STEP_RATIO);
    }

    await new Promise(resolve => setTimeout(resolve, REQUEST_DELAY_MS));
  }

  console.log(`\n[Anchor Agent] Hoàn tất. Tìm thấy ${toc.length - remainingToc.length}/${toc.length} tiêu đề.`);
  if (remainingToc.length > 0) {
    console.warn(`[Anchor Agent] CẢNH BÁO: Không tìm thấy các tiêu đề sau:`);
    remainingToc.forEach(t => console.warn(`- ${t.title}`));
  }

  writeFileSync(outputMd, normalizeEmptyLines(anchoredLines.join("\n")));
  console.log(`[Anchor Agent] Đã xuất file thành công: ${outputMd}`);
}

// ============================================================
// CLI ENTRY
// ============================================================
const isMain = import.meta.url === `file://${process.argv[1]}` || require.main === module;
if (isMain) {
  const [inputFile, tocFile, outputFile] = [process.argv[2] || "inputs/out.md", process.argv[3] || "inputs/toc.json", process.argv[4] || "outputs/out_anchored.md"];
  anchorHeadingsLLM(inputFile, tocFile, outputFile).catch(console.error);
}
