import Stripe from "stripe";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
const cacheUrl = process.env.REDIS_URL ?? "redis://localhost:6379";

export async function POST() {
  return Response.json({ ok: Boolean(stripe && cacheUrl) });
}
