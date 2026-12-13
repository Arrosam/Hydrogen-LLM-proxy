/**
 * The Google Gemini API codec (`google_generative_ai`, ARCH §5.4). Importing
 * this module registers it with the format registry.
 */
import { registerFormat } from "../registry";
import { GOOGLE_PART } from "./parts";
import { GoogleRequest } from "./request";
import { GoogleResponse } from "./response";

registerFormat(GOOGLE_PART.FAMILY, { request: GoogleRequest, response: GoogleResponse });

export { GoogleRequest, GoogleResponse };
export type { GoogleRenderOptions } from "./response";
export type { GoogleStreamContext } from "./stream";
export { googleFailure, GoogleResponseError } from "./errors";
