import { FxProvider } from "./types";

export const xeProvider: FxProvider = {
  name: "xe",
  async getRate(date, from, to) {
    const auth = Buffer.from(`${process.env.XE_API_ID}:${process.env.XE_API_KEY}`).toString("base64");
    const url = `https://xecdapi.xe.com/v1/historic_rate.json?from=${from}&to=${to}&date=${date}&amount=1`;
    const res = await fetch(url, { headers: { Authorization: `Basic ${auth}` } });
    if (!res.ok) throw new Error(`XE rate lookup failed (${res.status}): ${await res.text()}`);
    const body = await res.json();
    const mid = Number(body.to?.find((q: { quotecurrency: string }) => q.quotecurrency === to)?.mid);
    if (!mid || Number.isNaN(mid)) throw new Error(`XE returned no usable rate for ${from}/${to} on ${date}`);
    return mid;
  },
};
