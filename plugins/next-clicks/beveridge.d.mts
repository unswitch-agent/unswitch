export const BEVERIDGE_MODEL: string;

export interface Option {
  name: string;
  kind: string;
}

export function lexical(state: string, option: string): number[];
export function prompt(encode: (text: string) => number[], state: string, options: Option[]): { ids: number[]; question: [number, number]; places: [number, number][] };

export class Beveridge<T> {
  constructor(
    session: { run(feeds: Record<string, T>): Promise<Record<string, { data: ArrayLike<number> }>> },
    encode: (text: string) => number[],
    Tensor: new (type: string, data: never, dims: number[]) => T,
  );
  rank(state: string, options: Option[]): Promise<number[]>;
}
