import { FxProvider } from "./types";

export const oandaProvider: FxProvider = {
  name: "oanda",
  async getRate(date, from, to) {
    const url = `https://exchange-rates-api.oanda.com/v2/rates/spot.json?base=${from}&quote=${to}&data_set=OANDA&date_time=${date}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.OANDA_API_KEY}` } });
    if (!res.ok) throw new Error(`OANDA rate lookup failed (${res.status}): ${await res.text()}`);
    const body = await res.json();
    const quote = body.quotes?.[0];
    const mid = Number(quote?.average_midpoint ?? quote?.midpoint);
    if (!mid || Number.isNaN(mid)) throw new Error(`OANDA returned no usable rate for ${from}/${to} on ${date}`);
    return mid;
  },
};
