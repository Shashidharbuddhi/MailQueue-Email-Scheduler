import { Client } from "@elastic/elasticsearch";
import { env } from "./config.js";
export const elastic = new Client({
  node: env.ELASTICSEARCH_URL,
  ...(env.ELASTICSEARCH_API_KEY
    ? { auth: { apiKey: env.ELASTICSEARCH_API_KEY } }
    : {}),
});
export async function indexEmail(doc: {
  id: string;
  userId: string;
  recipient: string;
  subject: string;
  body: string;
  status: string;
  scheduledAt: Date;
  sentAt: Date | null;
}) {
  try {
    await elastic.index({
      index: "emails",
      id: doc.id,
      document: doc,
      refresh: false,
    });
  } catch (e) {
    console.error(
      "Email search indexing deferred:",
      e instanceof Error ? e.message : "unknown error",
    );
  }
}
