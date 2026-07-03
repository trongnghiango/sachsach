import { GoogleGenAI } from "@google/genai";

export type Provider = "gemini" | "openai" | "groq" | "anthropic" | "openrouter" | "deepseek";

export interface LLMConfig {
  provider: Provider;
  model: string;
  apiKeyEnv: string;
  baseURL?: string;
  temperature?: number;
}

// --- CONFIGURATIONS DYNAMICALLY READ FROM ENV ---
export const LLM_CONFIGS: Record<string, LLMConfig> = {
  deepseek: {
    provider: "deepseek",
    model: process.env.DEEPSEEK_MODEL || "deepseek-v4-flash",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    baseURL: process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com",
    temperature: 0.1,
  },
  gemini: {
    provider: "gemini",
    model: process.env.GEMINI_MODEL || "gemini-1.5-pro",
    apiKeyEnv: "GEMINI_API_KEY",
    baseURL: process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta",
    temperature: 0.1,
  },
  openai: {
    provider: "openai",
    model: process.env.OPENAI_MODEL || "gpt-4o",
    apiKeyEnv: "OPENAI_API_KEY",
    baseURL: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
    temperature: 0.1,
  },
  anthropic: {
    provider: "anthropic",
    model: process.env.ANTHROPIC_MODEL || "claude-3-5-sonnet-20241022",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    baseURL: process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com/v1",
    temperature: 0.1,
  },
  groq: {
    provider: "groq",
    model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
    apiKeyEnv: "GROQ_API_KEY",
    baseURL: process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1",
    temperature: 0.1,
  },
  openrouter: {
    provider: "openrouter",
    model: process.env.OPENROUTER_MODEL || "deepseek/deepseek-chat",
    apiKeyEnv: "OPENROUTER_API_KEY",
    baseURL: process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
    temperature: 0.1,
  }
};

// Global Gemini client instance cache
let geminiClient: GoogleGenAI | null = null;

/**
 * Trình quản lý gửi request chung cho các LLM.
 * Tự động chọn Provider dựa trên config.
 */
export async function generateContent(
  prompt: string,
  schema: any, // JSON schema cho structured output
  configKey: string = "gemini"
): Promise<string> {
  const config = LLM_CONFIGS[configKey];
  if (!config) {
    throw new Error(`LLM Config '${configKey}' không tồn tại!`);
  }

  const apiKey = process.env[config.apiKeyEnv];
  if (!apiKey || apiKey.trim() === "") {
    throw new Error(`Missing API Key`); // Handled by generateWithRetry to skip immediately
  }

  console.log(`[LLM Manager] Đang gọi ${config.provider} (Model: ${config.model})...`);

  switch (config.provider) {
    case "gemini":
      return await callGemini(prompt, schema, config, apiKey);
    case "openai":
    case "groq":
    case "openrouter":
    case "deepseek":
      return await callOpenAICompatible(prompt, schema, config, apiKey);
    case "anthropic":
      return await callAnthropic(prompt, schema, config, apiKey);
    default:
      throw new Error(`Provider ${config.provider} chưa được hỗ trợ!`);
  }
}

async function callGemini(prompt: string, schema: any, config: LLMConfig, apiKey: string): Promise<string> {
  if (!geminiClient) {
    const options: any = { apiKey };
    if (config.baseURL) {
      options.baseURL = config.baseURL;
    }
    geminiClient = new GoogleGenAI(options);
  }

  const response = await geminiClient.models.generateContent({
    model: config.model,
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      responseSchema: schema,
      temperature: config.temperature ?? 0.1,
    },
  });

  return response.text || "";
}

async function callOpenAICompatible(prompt: string, schema: any, config: LLMConfig, apiKey: string): Promise<string> {
  const baseURL = config.baseURL || "https://api.openai.com/v1";
  
  // Ép LLM trả về JSON hợp lệ với format mô tả
  const systemPrompt = `You are a helpful assistant. You MUST return ONLY valid JSON that matches this schema:\n${JSON.stringify(schema, null, 2)}`;

  const body: any = {
    model: config.model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: prompt }
    ],
    temperature: config.temperature ?? 0.1,
    response_format: { type: "json_object" } // Yêu cầu trả về JSON object
  };

  const res = await fetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errorBody = await res.text();
    throw new Error(`OpenAI-Compatible API Error: ${res.status} - ${errorBody}`);
  }

  const data = await res.json();
  return data.choices[0].message.content;
}

async function callAnthropic(prompt: string, schema: any, config: LLMConfig, apiKey: string): Promise<string> {
  const systemPrompt = `You are a helpful assistant. You MUST return ONLY valid JSON that matches this schema:\n${JSON.stringify(schema, null, 2)}\nDo not wrap the JSON in markdown blocks, return raw JSON string.`;
  const baseURL = config.baseURL || "https://api.anthropic.com/v1";

  const res = await fetch(`${baseURL}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: config.model,
      max_tokens: 4096,
      temperature: config.temperature ?? 0.1,
      system: systemPrompt,
      messages: [
        { role: "user", content: prompt }
      ]
    })
  });

  if (!res.ok) {
    const errorBody = await res.text();
    throw new Error(`Anthropic API Error: ${res.status} - ${errorBody}`);
  }

  const data = await res.json();
  return data.content[0].text;
}

/**
 * Hàm bao bọc gọi LLM có kèm theo Retry & Fallback
 */
export async function generateWithRetry(
  prompt: string,
  schema: any,
  configsToTry: string[] = ["deepseek", "gemini", "openai", "anthropic", "groq"],
  retriesPerConfig: number = 2,
  delayMs: number = 3000
): Promise<any> {
  for (const configKey of configsToTry) {
    const config = LLM_CONFIGS[configKey];
    if (!config) {
      continue;
    }
    
    // Check key before attempting
    const apiKey = process.env[config.apiKeyEnv];
    if (!apiKey || apiKey.trim() === "") {
      console.log(`[LLM Manager] ⏭️ Skipping provider '${configKey}' (API key is null, empty, or undefined)`);
      continue;
    }

    for (let attempt = 1; attempt <= retriesPerConfig; attempt++) {
      try {
        const rawJsonStr = await generateContent(prompt, schema, configKey);
        
        // Cố gắng làm sạch chuỗi JSON nếu LLM lỡ bao bọc markdown ```json ... ```
        const cleanedStr = rawJsonStr.replace(/^```json\s*/, "").replace(/```$/, "").trim();
        return JSON.parse(cleanedStr);

      } catch (error: any) {
        console.warn(`[LLM Manager] ⚠️ Lỗi với ${configKey} (Lần thử ${attempt}/${retriesPerConfig}): ${error.message}`);
        
        if (error.message.includes("Missing API Key")) {
           break; 
        }

        // Lỗi 429 hoặc Quota -> Thử lại nếu còn lượt, nếu không thì sang config khác
        if (attempt < retriesPerConfig) {
          const waitTime = error.message.includes("429") || error.message.includes("quota") ? 10000 : delayMs;
          console.log(`[LLM Manager] Đợi ${waitTime}ms trước khi thử lại...`);
          await new Promise(resolve => setTimeout(resolve, waitTime));
        }
      }
    }
    console.warn(`[LLM Manager] ❌ Đã thất bại hoàn toàn với '${configKey}'. Chuyển sang provider dự phòng tiếp theo...`);
  }

  throw new Error("[LLM Manager] Tất cả các cấu hình LLM đều thất bại hoặc không có API key hợp lệ.");
}
