import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The link utilityProcess is the Circles network bundle (vite.circlesNetwork.config.ts), which
 * sits next to the main bundle. The path is resolved here so stackHost doesn't import Circles.
 */
export const LINK_ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'circlesNetwork.js');
