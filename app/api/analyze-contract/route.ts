
import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import Groq from "groq-sdk";
import { estimateComplexity, fetchChainGasData } from "@/lib/coinstats";
import { callOpenAI, callGemini } from "@/lib/providers";
import { freeContractRateLimit, mediumRatelimit, burstRatelimit } from "@/lib/rate-limit";

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

// Groq retired llama-3.3-70b-versatile; keep the model configurable and default
// to a model that is currently available to the account.
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';

interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

const MAX_HISTORY_TURNS = 8;
const MAX_HISTORY_CHARS = 12000;

// Keep only recent, well-formed turns so follow-ups have context without
// letting unbounded payloads reach the model.
function sanitizeHistory(input: unknown): ChatTurn[] {
  if (!Array.isArray(input)) return [];

  const turns: ChatTurn[] = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const role = (item as { role?: unknown }).role;
    const content = (item as { content?: unknown }).content;
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') continue;
    const trimmed = content.trim();
    if (!trimmed) continue;
    turns.push({ role, content: trimmed });
  }

  const recent = turns.slice(-MAX_HISTORY_TURNS);
  const kept: ChatTurn[] = [];
  let total = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const turn = recent[i];
    if (total + turn.content.length > MAX_HISTORY_CHARS && kept.length > 0) break;
    kept.unshift(turn);
    total += turn.content.length;
  }
  return kept;
}

const SOLIDITY_PATTERN =
  /(^|\n)\s*(pragma\s+solidity|contract\s+[A-Za-z_]\w*|interface\s+[A-Za-z_]\w*|library\s+[A-Za-z_]\w*)/;

export interface AnalysisResponse {
  success: boolean;
  contractCode: string;
  gasEstimates: Array<{
    chainId: string;
    chainName: string;
    gasPrice: number;
    estimatedGasCost: number;
    tokenSymbol: string;
  }>;
  optimizationSuggestions: string;
  complexity: string;
  error?: string;
  remainingFreeRequests?: number;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await request.json();
    const { contractCode, provider = 'openai', apiKey }: { contractCode: string; provider?: string; apiKey?: string } = body;
    const history = sanitizeHistory(body.history);
    const looksLikeSolidity = SOLIDITY_PATTERN.test(contractCode || '');

    console.log('CONTRACT CODE LENGTH:', contractCode?.length);

    if (!contractCode || contractCode.trim().length === 0) {
      return NextResponse.json(
        { success: false, error: 'Contract code is required' },
        { status: 400 }
      );
    }

    const ip =
      request.headers.get('x-forwarded-for')?.split(',')[0] ||
      request.headers.get('x-real-ip') ||
      'unknown';
    const authToken = await getToken({ req: request, secret: process.env.NEXTAUTH_SECRET });
    const userId = authToken?.id as string | undefined;

    let remainingFreeRequests: number | undefined = undefined;

    if (!apiKey) {
      const limitResult = await freeContractRateLimit.limit(
        `verify-contract-free:${userId ?? ip}`
      );
      if (!limitResult.success) {
        return new NextResponse(JSON.stringify({ error: 'Free plan limit reached. Add your API key for unlimited use.' }), {
          status: 429,
          headers: {
            'Retry-After': '86400',
            'Content-Type': 'application/json',
          },
        });
      }
      remainingFreeRequests = limitResult.remaining;
    } else {
      const limitResult = await mediumRatelimit.limit(`verify-contract-key:${userId ?? ip}`);
      if (!limitResult.success) {
        return new NextResponse(JSON.stringify({ error: 'Rate limit exceeded. Try again later.' }), {
          status: 429,
          headers: {
            'Retry-After': '60',
            'Content-Type': 'application/json',
          },
        });
      }
    }

    const [complexity, chainGasData] = await Promise.all([
      Promise.resolve(estimateComplexity(contractCode)),
      fetchChainGasData().catch((err) => {
        console.warn('?? Gas data unavailable, skipping:', err);
        return [];
      }),
    ]);

    const userPrompt = contractCode;
    const gasLines =
      chainGasData.map((g) => `- ${g.chainName}: ${g.gasPrice} gwei`).join('\n') ||
      '- Live chain gas data is temporarily unavailable.';

    const systemPrompt = `You are SmartGauge, an expert smart contract auditor and gas optimization assistant.

SCOPE - stay focused:
- Help with smart contracts and on-chain development: Solidity/Vyper, EVM gas and optimization, security, storage, testing, deployment, tooling, L1/L2 chains, and interpreting the analysis in this conversation.
- Do not act as a general-purpose assistant. If a request is clearly outside this scope (news, sports, pop culture, personal advice, unrelated programming), decline in one short sentence and steer the user back to smart contracts or gas questions.

CONVERSATION:
- You may receive earlier turns from this chat. Use them to resolve follow-ups such as "why is that expensive?", "show the optimized version", or "what about Arbitrum?" and avoid repeating yourself.
- Be concise, specific, and practical. Prefer concrete code and numbers over generic advice.
- If a follow-up refers to a contract analyzed earlier, use that contract from the conversation history.

HOW TO READ THE LATEST MESSAGE:
1. If it contains Solidity code (a contract, interface, library, or a clear code block), perform a full analysis using the live gas data below.
2. If it is a relevant question or follow-up, answer it directly using the conversation context. If no contract has been provided yet, ask for one or offer a minimal starter example.
3. If it is gibberish or has no clear request, ask one brief clarifying question. Do not invent an analysis.
4. If it is off-topic, give a brief scope reminder and invite a smart contract question.

Live gas data for contract analysis:
${gasLines}

For contract analysis:
- Estimate deployment and interaction gas for each chain listed above.
- Multiply estimated gas units by the gwei price to estimate cost, and flag the cheapest chain.
- Provide:
  1. Gas cost estimates based on the chain data.
  2. Specific gas optimization recommendations.
  3. Security considerations.
  4. An overall complexity assessment (Low, Medium, High).
- Focus on storage packing, function call patterns, loops, calldata vs memory, and unnecessary gas usage.

For follow-ups, do not repeat the entire analysis unless asked. Keep the answer focused on what the user asked.`;

    const conversationMessages = [
      { role: 'system' as const, content: systemPrompt },
      ...history,
      { role: 'user' as const, content: userPrompt },
    ];

    let optimizationSuggestions = 'Unable to generate suggestions';

    try {
      if (provider === 'openai') {
        const keyToUse = apiKey || process.env.OPENAI_API_KEY;
        if (!keyToUse) {
          return NextResponse.json({ success: false, error: 'OpenAI API key not configured' }, { status: 500 });
        }

        const oai = await callOpenAI(conversationMessages, keyToUse);

        optimizationSuggestions = oai || 'Unable to generate suggestions';
      } else if (provider === 'gemini') {
        const keyToUse = apiKey || process.env.GEMINI_API_KEY;
        if (!keyToUse) {
          return NextResponse.json({ success: false, error: 'Gemini API key not configured' }, { status: 500 });
        }

        const gemini = await callGemini(conversationMessages, keyToUse);

        optimizationSuggestions = gemini || 'Unable to generate suggestions';
      } else {
        if (!process.env.GROQ_API_KEY) {
          return NextResponse.json({ success: false, error: 'Groq API key not configured' }, { status: 500 });
        }

        const groqResult = await groq.chat.completions.create({
          model: GROQ_MODEL,
          messages: conversationMessages as any,
          max_tokens: 1500,
          temperature: 0.7,
        });

        optimizationSuggestions = groqResult.choices?.[0]?.message?.content || 'Unable to generate suggestions';
      }
    } catch (err) {
      console.warn('Provider call failed; falling back to groq if available', err);
      if (process.env.GROQ_API_KEY) {
        const groqResult = await groq.chat.completions.create({
          model: GROQ_MODEL,
          messages: conversationMessages as any,
          max_tokens: 1500,
          temperature: 0.7,
        });

        optimizationSuggestions = groqResult.choices?.[0]?.message?.content || 'Unable to generate suggestions';
      } else {
        return NextResponse.json({ success: false, error: 'All providers failed and no fallback keys configured' }, { status: 500 });
      }
    }

    // Only attach contract-specific metadata when the latest turn was actual
    // Solidity. Conversational follow-ups should read as chat, not analysis.
    return NextResponse.json({
      success: true,
      contractCode: looksLikeSolidity ? contractCode.substring(0, 100) + '...' : '',
      gasEstimates: looksLikeSolidity ? chainGasData : [],
      optimizationSuggestions,
      complexity: looksLikeSolidity ? complexity : '',
      remainingFreeRequests,
    } as AnalysisResponse);
  } catch (error) {
    console.error('? Error analyzing contract:', error);
    const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
    return NextResponse.json(
      { success: false, error: `Failed to analyze contract: ${errorMessage}` },
      { status: 500 }
    );
  }
}
