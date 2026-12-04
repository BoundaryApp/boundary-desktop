import type { StackOwnModel } from '../../../shared/types/stackLocation';
import { getStackFiles } from '../stackHost/activeStack';
import { isRemoteStackLocation } from '../stackHost/stackHostLocation';
import type { StackFiles } from '../stackHost/types';
import { parseEnv } from './stackEnv';

/**
 * The model a stack on another computer is set up with in its `.env`, which it answers with
 * while Boundary has applied none. Null for the local stack, whose model Boundary applies, and
 * when the `.env` can't be read (not connected yet, or missing).
 */
export async function readStackOwnModel(files: StackFiles = getStackFiles()): Promise<StackOwnModel | null> {
  if (!isRemoteStackLocation()) return null;
  let contents: string | null;
  try {
    contents = await files.readText('stack', '.env');
  } catch {
    return null;
  }
  if (contents === null) return null;
  const env = parseEnv(contents);
  return { modelId: env.LLM_MODEL?.trim() || null, endpointUrl: env.LLM_BINDING_HOST?.trim() || null };
}
