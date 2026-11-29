import { centralWritePath, fileWriteContext } from '../file-write-context.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { getApiKey, hasApiKey } from '../auth.js';
import { geminiFetch } from '../client.js';
import {
  NanoBananaError,
  geminiNetworkError,
  ACCEPTED_MODELS,
  resolveModel,
  SUPPORTED_ASPECT_RATIOS,
  SUPPORTED_IMAGE_SIZES,
  supportsImageSize,
  unsupportedImageSizePayload,
  normaliseImageMimeType,
  type GenerationConfig,
  type ImageConfig,
} from '../types.js';
import { resolveSavePath, writeContainedFileExclusive } from './path-safety.js';
import { wrapUntrusted } from '../untrusted-content.js';
import { logError } from '../key-filter.js';

const MODEL_DESCRIPTION =
  'Model to use: "gemini-3.1-flash-image" (Nano Banana 2, default — pro-quality at flash speed), ' +
  '"gemini-3-pro-image" (Nano Banana Pro — highest quality), ' +
  '"gemini-nano-banana-2.1" (Nano Banana 2.1 — newer than the default, always thinks before drawing, so slower and billed for thinking), or ' +
  '"gemini-2.5-flash-image" (original Nano Banana — fast, legacy; ~1K output only)';

const IMAGE_SIZE_DESCRIPTION =
  'Output resolution: "1K" (default, ~1024px), "2K", or "4K". ' +
  'Only sent to the Gemini 3 image models and gemini-nano-banana-2.1 — gemini-2.5-flash-image always produces ~1K.';

export function registerGenerateTools(server: McpServer): void {
  server.registerTool(
    'nano_banana_generate',
    {
      title: 'Generate Image (Nano Banana)',
      description:
        `Generate images from text descriptions using Google Gemini's image generation capabilities.\n\n` +
        `Use this when the user asks you to create, generate, draw, or design an image, illustration, or visual content using Gemini/Google AI.\n\n` +
        `The generated image will appear inline in the conversation. You can also save it to disk by providing save_path.\n\n` +
        `Tips for good prompts:\n` +
        `- Be specific about style, colors, composition, and mood\n` +
        `- Mention artistic styles if relevant (e.g., "watercolor", "minimalist", "photorealistic")\n` +
        `- Include details about lighting, perspective, and background`,
      _meta: { 'files/writeOutputs': { version: 1, outputs: [{ selector: ['save_path'], target: 'parent', expandTilde: true }] } },
      inputSchema: z.object({
        prompt: z.string().min(1).describe('Text description of the image to generate'),
        model: z.enum(ACCEPTED_MODELS).optional().describe(MODEL_DESCRIPTION),
        aspect_ratio: z.enum(SUPPORTED_ASPECT_RATIOS).optional().describe('Aspect ratio for the generated image (default: 1:1)'),
        image_size: z.enum(SUPPORTED_IMAGE_SIZES).optional().describe(IMAGE_SIZE_DESCRIPTION),
        save_path: z.string().optional().describe('Optional file path to save the image. When connected to a host that authorizes file writes, its path permission decision applies. Standalone clients require the path inside the workspace directory.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (input, extra): Promise<CallToolResult> => {
      const writes = fileWriteContext(server.server.getClientCapabilities(), extra);
      if (input.save_path) centralWritePath(writes, input.save_path, ['save_path'], 'parent');
      if (!hasApiKey()) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              error: 'Gemini API key not configured',
              code: 'AUTH_REQUIRED',
              resolution: 'Configure your Gemini API key. Get one at https://aistudio.google.com/api-keys',
              next_step: {
                action: 'The user adds the Gemini API key in Settings → Connectors in the app. Do not ask for it in chat.',
                get_key_from: 'https://aistudio.google.com/api-keys',
              },
            }, null, 2),
          }],
          isError: true,
        };
      }

      const model = resolveModel(input.model);

      if (input.image_size && !supportsImageSize(model)) {
        return {
          content: [{ type: 'text', text: JSON.stringify(unsupportedImageSizePayload(model, input.image_size), null, 2) }],
          isError: true,
        };
      }

      const generationConfig: GenerationConfig = { responseModalities: ['TEXT', 'IMAGE'] };
      const imageConfig: ImageConfig = {};
      if (input.aspect_ratio) imageConfig.aspectRatio = input.aspect_ratio;
      if (input.image_size) imageConfig.imageSize = input.image_size;
      if (Object.keys(imageConfig).length > 0) {
        generationConfig.imageConfig = imageConfig;
      }

      const requestBody = {
        contents: [{ parts: [{ text: input.prompt }] }],
        generationConfig,
      };

      let data;
      try {
        data = await geminiFetch(getApiKey(), model, requestBody);
      } catch (error) {
        if (error instanceof NanoBananaError) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: error.message, code: error.code, resolution: error.resolution }) }],
            isError: true,
          };
        }
        // geminiFetch maps its own failures; the text of anything else could
        // quote the request URL, which carries the key.
        logError('[NanoBanana] generation request failed:', error);
        const safe = geminiNetworkError();
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: safe.message, code: safe.code, resolution: safe.resolution }, null, 2) }],
          isError: true,
        };
      }

      // Check for prompt blocks. The blockReason is external, vendor-authored
      // text — envelope it (invariant #6) rather than interpolating it raw.
      const candidates = data.candidates;
      if (!candidates || !candidates.length) {
        const blockReason = data.promptFeedback?.blockReason;
        if (blockReason) {
          const safeReason = wrapUntrusted(blockReason, 'gemini') ?? blockReason;
          return {
            content: [{ type: 'text', text: `Prompt was blocked: ${safeReason}. Please try a different prompt.` }],
            isError: true,
          };
        }
        return {
          content: [{ type: 'text', text: 'No image generated — API returned no results' }],
          isError: true,
        };
      }

      // Extract image and text from response
      const parts = candidates[0]?.content?.parts || [];
      let imageData: string | null = null;
      let imageMimeType: string | null = null;
      let textResponse: string | null = null;

      for (const part of parts) {
        if (part.inlineData?.data) {
          try {
            imageMimeType = normaliseImageMimeType(part.inlineData.mimeType, part.inlineData.data);
            imageData = part.inlineData.data;
          } catch (error) {
            if (error instanceof NanoBananaError) {
              return {
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: error.message,
                    code: error.code,
                    resolution: error.resolution,
                  }, null, 2),
                }],
                isError: true,
              };
            }
            throw error;
          }
        } else if (part.text) {
          textResponse = part.text;
        }
      }

      if (!imageData || !imageMimeType) {
        // The model's free-text part is external, model-authored content —
        // envelope it (invariant #6) rather than returning it raw.
        const responseText = textResponse
          // wrapUntrusted only passes `undefined` through for undefined input;
          // the fallback keeps the type narrow without a non-null assertion.
          ? wrapUntrusted(textResponse, 'gemini') ?? textResponse
          : 'No image was generated. The model may not support image generation for this prompt.';
        return {
          content: [{ type: 'text', text: responseText }],
          isError: true,
        };
      }

      logError('[NanoBanana] Image generated successfully');

      // Optionally save to disk with path traversal protection
      let savedPath: string | null = null;
      if (input.save_path) {
        const resolveResult = resolveSavePath(input.save_path, imageMimeType, writes);
        if (!resolveResult.ok) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: resolveResult.error }) }],
            isError: true,
          };
        }
        // The write goes through writeContainedFileExclusive: the
        // destination directory is re-canonicalised at write time (a
        // directory swap since resolveSavePath fails closed), the bytes are
        // staged in a fresh mkdtemp dir and hard-linked into place — an
        // existing file (or planted symlink) at the target is never
        // truncated or followed.
        const writeResult = writeContainedFileExclusive(resolveResult.path, Buffer.from(imageData, 'base64'), writes);
        if (writeResult.ok) {
          savedPath = writeResult.path;
          logError(`[NanoBanana] Saved to: ${savedPath}`);
        } else {
          const isExists = writeResult.reason === 'exists';
          const errMsg = isExists ? 'a file already exists at that path' : writeResult.error;
          const saveCode = isExists ? 'SAVE_EXISTS' : 'SAVE_FAILED';
          const saveResolution = isExists
            ? 'Choose a different save_path (or delete the existing file) and try again. The generated image is included inline in this result.'
            : 'Check that the save path is inside the workspace and writable, then try again. The generated image is included inline in this result.';
          logError(`[NanoBanana] Failed to save: ${errMsg}`);
          // The image was generated but the requested save failed — surface
          // that as an error instead of silently reporting success. The image
          // is still returned inline so the generation is not lost.
          return {
            content: [
              { type: 'text', text: JSON.stringify({ ok: false, error: `Image generated but could not be saved to ${resolveResult.path}: ${errMsg}`, code: saveCode, resolution: saveResolution }, null, 2) },
              { type: 'image', data: imageData, mimeType: imageMimeType },
            ],
            isError: true,
          };
        }
      }

      const textMessage = savedPath
        ? `Image generated with ${model} and saved to: ${savedPath}`
        : `Image generated with ${model}.`;

      return {
        content: [
          { type: 'text', text: textMessage },
          { type: 'image', data: imageData, mimeType: imageMimeType },
        ],
      };
    },
  );
}
