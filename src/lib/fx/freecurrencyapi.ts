import { FxProvider } from "./types";

export const freecurrencyProvider: FxProvider = {
  name: "freecurrencyapi",
  async getRate(date, from, to) {
    const url = `https://api.freecurrencyapi.com/v1/historical?apikey=${process.env.FREECURRENCY_API_KEY}&date=${date}&base_currency=${from}&currencies=${to}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`freecurrencyapi rate lookup failed (${res.status}): ${await res.text()}`);
    const body = await res.json();
    const rate = Number(body.data?.[date]?.[to]);
    if (!rate || Number.isNaN(rate)) throw new Error(`freecurrencyapi returned no usable rate for ${from}/${to} on ${date}`);
    return rate;
  },
};
