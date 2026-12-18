// EdgeOne Makers Node.js Cloud Function catch-all: /api/*
import { handleApi } from '../_lib/api.js';

export async function onRequest(context) {
  return handleApi(context);
}
