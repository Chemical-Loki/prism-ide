export interface QuantMultiplier {
  label: string;
  diskMult: number;
  ramMult: number;
}

export interface CodingModelEntry {
  id: string;
  family: string;
  size: string;
  title: string;
  summary: string;
  baseDiskGb: number;
  baseRamGb: number;
  quantTags: Record<string, string>;
}

export const QUANT_MULTIPLIERS: Record<string, QuantMultiplier> = {
  q4_K_M: { label: 'Q4_K_M (Fast / Low RAM)', diskMult: 1.0, ramMult: 1.0 },
  q5_K_M: { label: 'Q5_K_M (Balanced)', diskMult: 1.25, ramMult: 1.25 },
  q8_0: { label: 'Q8_0 (High Quality)', diskMult: 1.75, ramMult: 1.75 },
};

export const CURATED_CODING_MODELS: CodingModelEntry[] = [
  {
    id: 'qwen2.5-coder:1.5b',
    family: 'qwen2.5-coder',
    size: '1.5b',
    title: 'Qwen 2.5 Coder 1.5B',
    summary: 'Ultra-fast local completions & quick fixes',
    baseDiskGb: 1.1,
    baseRamGb: 3.0,
    quantTags: {
      q4_K_M: 'qwen2.5-coder:1.5b-instruct-q4_K_M',
      q5_K_M: 'qwen2.5-coder:1.5b-instruct-q5_K_M',
      q8_0: 'qwen2.5-coder:1.5b-instruct-q8_0',
    },
  },
  {
    id: 'qwen2.5-coder:3b',
    family: 'qwen2.5-coder',
    size: '3b',
    title: 'Qwen 2.5 Coder 3B',
    summary: 'Best lightweight coder for 8 GB laptops',
    baseDiskGb: 2.0,
    baseRamGb: 5.0,
    quantTags: {
      q4_K_M: 'qwen2.5-coder:3b-instruct-q4_K_M',
      q5_K_M: 'qwen2.5-coder:3b-instruct-q5_K_M',
      q8_0: 'qwen2.5-coder:3b-instruct-q8_0',
    },
  },
  {
    id: 'qwen2.5-coder:7b',
    family: 'qwen2.5-coder',
    size: '7b',
    title: 'Qwen 2.5 Coder 7B',
    summary: 'Sweet-spot local coder for 16 GB laptops',
    baseDiskGb: 4.7,
    baseRamGb: 8.0,
    quantTags: {
      q4_K_M: 'qwen2.5-coder:7b-instruct-q4_K_M',
      q5_K_M: 'qwen2.5-coder:7b-instruct-q5_K_M',
      q8_0: 'qwen2.5-coder:7b-instruct-q8_0',
    },
  },
  {
    id: 'deepseek-coder:6.7b',
    family: 'deepseek-coder',
    size: '6.7b',
    title: 'DeepSeek Coder 6.7B',
    summary: 'Strong Python & TypeScript debugging',
    baseDiskGb: 3.8,
    baseRamGb: 7.5,
    quantTags: {
      q4_K_M: 'deepseek-coder:6.7b-instruct-q4_K_M',
      q5_K_M: 'deepseek-coder:6.7b-instruct-q5_K_M',
      q8_0: 'deepseek-coder:6.7b-instruct-q8_0',
    },
  },
  {
    id: 'qwen2.5-coder:14b',
    family: 'qwen2.5-coder',
    size: '14b',
    title: 'Qwen 2.5 Coder 14B',
    summary: 'High-accuracy refactoring & multi-file logic',
    baseDiskGb: 9.0,
    baseRamGb: 16.0,
    quantTags: {
      q4_K_M: 'qwen2.5-coder:14b-instruct-q4_K_M',
      q5_K_M: 'qwen2.5-coder:14b-instruct-q5_K_M',
      q8_0: 'qwen2.5-coder:14b-instruct-q8_0',
    },
  },
  {
    id: 'qwen2.5-coder:32b',
    family: 'qwen2.5-coder',
    size: '32b',
    title: 'Qwen 2.5 Coder 32B',
    summary: 'Workstation-grade local coding (32 GB+ RAM)',
    baseDiskGb: 19.8,
    baseRamGb: 28.0,
    quantTags: {
      q4_K_M: 'qwen2.5-coder:32b-instruct-q4_K_M',
      q5_K_M: 'qwen2.5-coder:32b-instruct-q5_K_M',
      q8_0: 'qwen2.5-coder:32b-instruct-q8_0',
    },
  },
];

export interface RecommendedModelRow extends CodingModelEntry {
  quant: string;
  tag: string;
  estimatedDiskGb: number;
  requiredRamGb: number;
  fitsRam: boolean;
  recommended: boolean;
}

export function buildRecommendedCatalog(ramGb: number, quant: string): RecommendedModelRow[] {
  const mult = QUANT_MULTIPLIERS[quant] ?? QUANT_MULTIPLIERS.q4_K_M;
  const rows = CURATED_CODING_MODELS.map((m) => {
    const estimatedDiskGb = Number((m.baseDiskGb * mult.diskMult).toFixed(1));
    const requiredRamGb = Number((m.baseRamGb * mult.ramMult).toFixed(1));
    const fitsRam = ramGb >= requiredRamGb;
    return {
      ...m,
      quant,
      tag: m.quantTags[quant] ?? m.id,
      estimatedDiskGb,
      requiredRamGb,
      fitsRam,
      recommended: false,
    };
  });

  const fitting = rows.filter((r) => r.fitsRam);
  if (fitting.length > 0) {
    fitting[fitting.length - 1].recommended = true;
  } else if (rows.length > 0) {
    rows[0].recommended = true;
  }
  return rows;
}
