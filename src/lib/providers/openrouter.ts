import OpenAI from "openai";
import { ReviewError } from "../errors";
import { withProviderRouting } from "../provider-policy";
import { assertUnderCap, recordSpend } from "../spend";
import {
  isUsableReview,
  reviewResultSchema,
  type ReviewResult,
} from "../validation";
import {
  MAX_OUTPUT_TOKENS,
  MAX_RETRIES,
  REASONING_TOKEN_BUDGET,
  REVIEW_TOOL_NAME,
  REVIEW_TOOL_SCHEMA,
  SYSTEM_PROMPT,
  buildUserPrompt,
  timeoutsFor,
  withDeadline,
  type ReviewInput,
} from "./shared";

/**
 * A model that answers with no tool call, or a tool call with neither a summary
 * nor a finding, has not failed the way a 4xx has: the same request usually
 * returns a real review on the next try (Claude Sonnet 5 returned an empty review
 * on batch 1 of 10 in the 2026-10-10 release vet, then 5-6 findings on the
 * others). The SDK's own retry only covers HTTP errors, so retry these once here.
 * "Ran out of output tokens" is not retried: it repeats.
 */
const RETRYABLE = /returned an empty review|did not return a structured review/;

export async function reviewWithOpenRouter(
  providerModel: string,
  input: ReviewInput
): Promise<ReviewResult> {
  const started = Date.now();
  try {
    return await reviewOnce(providerModel, input);
  } catch (err) {
    // A retry that starts after half the deadline is gone can double a slow
    // model's time on the batch, so only retry a quick failure.
    const quick = Date.now() - started < timeoutsFor(providerModel).deadlineMs / 2;
    if (err instanceof ReviewError && RETRYABLE.test(err.message) && quick) {
      return reviewOnce(providerModel, input);
    }
    throw err;
  }
}

async function reviewOnce(
  providerModel: string,
  input: ReviewInput
): Promise<ReviewResult> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new ReviewError("OPENROUTER_API_KEY is not configured on the server.");
  }

  assertUnderCap(providerModel);

  const { requestTimeoutMs, deadlineMs } = timeoutsFor(providerModel);
  const client = new OpenAI({
    apiKey,
    baseURL: "https://openrouter.ai/api/v1",
    timeout: requestTimeoutMs,
    maxRetries: MAX_RETRIES,
  });

  let completion;
  try {
    completion = await withDeadline(
      client.chat.completions.create(
        withProviderRouting({
        model: providerModel,
        max_tokens: MAX_OUTPUT_TOKENS,
        // OpenRouter's unified reasoning control; models that don't think ignore it.
        reasoning: { max_tokens: REASONING_TOKEN_BUDGET },
        tools: [
          {
            type: "function",
            function: {
              name: REVIEW_TOOL_NAME,
              description: "Submit the structured code review findings.",
              parameters: REVIEW_TOOL_SCHEMA,
            },
          },
        ],
        tool_choice: {
          type: "function",
          function: { name: REVIEW_TOOL_NAME },
        },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserPrompt(input) },
        ],
        })
      ),
      providerModel,
      deadlineMs
    );
  } catch (err) {
    if (err instanceof ReviewError) throw err;
    console.error(`[review] OpenRouter request failed (${providerModel}):`, err);
    throw new ReviewError(
      `OpenRouter request failed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  // Billed whether or not the answer turns out usable, so recorded first.
  recordSpend(providerModel, completion.usage);

  const choice = completion.choices[0];
  const toolCall = choice?.message?.tool_calls?.[0];
  if (!toolCall || !("function" in toolCall)) {
    // "length" means the output budget ran out first (usually on thinking),
    // which is a budget problem, not a model that ignored the tool.
    throw new ReviewError(
      choice?.finish_reason === "length"
        ? `${providerModel} ran out of output tokens before returning a review.`
        : `${providerModel} did not return a structured review.`
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(toolCall.function.arguments);
  } catch {
    throw new ReviewError(`${providerModel} returned unparseable tool arguments.`);
  }

  const parsed = reviewResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ReviewError(
      `${providerModel} returned an unexpected review shape: ${parsed.error.message}`
    );
  }

  if (!isUsableReview(parsed.data)) {
    throw new ReviewError(`${providerModel} returned an empty review.`);
  }

  return parsed.data;
}
