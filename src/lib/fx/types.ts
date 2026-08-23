export interface FxProvider {
  name: string;
  getRate(date: string, from: string, to: string): Promise<number>;
}
