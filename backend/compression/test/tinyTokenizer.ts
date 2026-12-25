import fs from "node:fs";
import path from "node:path";

function bytesToUnicode(): string[] {
  const printable = [
    ...Array.from({ length: 94 }, (_, i) => 33 + i),
    ...Array.from({ length: 12 }, (_, i) => 161 + i),
    ...Array.from({ length: 82 }, (_, i) => 174 + i),
  ];
  const map = new Array<string>(256);
  let extra = 0;
  for (let byte = 0; byte < 256; byte++) {
    map[byte] = String.fromCharCode(
      printable.includes(byte) ? byte : 256 + extra++,
    );
  }
  return map;
}

export const SPECIAL_TOKENS = ["[CLS]", "[SEP]", "[PAD]", "[UNK]"];
export const FIRST_MERGED_ID = SPECIAL_TOKENS.length + 256;

export const TINY_MERGES: [string, string][] = [
  ["t", "h"],
  ["th", "e"],
  ["\u0120", "the"],
  ["k", "e"],
  ["ke", "y"],
  ["\u0120", "key"],
];

export function writeTinyTokenizer(
  dir: string,
  mergeFormat: "pairs" | "strings",
): void {
  const vocab: Record<string, number> = {};
  SPECIAL_TOKENS.forEach((token, id) => (vocab[token] = id));
  bytesToUnicode().forEach(
    (char, i) => (vocab[char] = SPECIAL_TOKENS.length + i),
  );
  TINY_MERGES.forEach(([a, b], i) => (vocab[a + b] = FIRST_MERGED_ID + i));
  const special = (content: string) => ({
    id: vocab[content],
    content,
    single_word: false,
    lstrip: false,
    rstrip: false,
    normalized: false,
    special: true,
  });
  const tokenizer = {
    version: "1.0",
    truncation: null,
    padding: null,
    added_tokens: SPECIAL_TOKENS.map(special),
    normalizer: { type: "NFC" },
    pre_tokenizer: {
      type: "ByteLevel",
      add_prefix_space: false,
      trim_offsets: true,
      use_regex: true,
    },
    post_processor: {
      type: "TemplateProcessing",
      single: [
        { SpecialToken: { id: "[CLS]", type_id: 0 } },
        { Sequence: { id: "A", type_id: 0 } },
        { SpecialToken: { id: "[SEP]", type_id: 0 } },
      ],
      pair: [
        { SpecialToken: { id: "[CLS]", type_id: 0 } },
        { Sequence: { id: "A", type_id: 0 } },
        { SpecialToken: { id: "[SEP]", type_id: 0 } },
        { Sequence: { id: "B", type_id: 0 } },
        { SpecialToken: { id: "[SEP]", type_id: 0 } },
      ],
      special_tokens: {
        "[CLS]": { id: "[CLS]", ids: [vocab["[CLS]"]], tokens: ["[CLS]"] },
        "[SEP]": { id: "[SEP]", ids: [vocab["[SEP]"]], tokens: ["[SEP]"] },
      },
    },
    decoder: {
      type: "ByteLevel",
      add_prefix_space: true,
      trim_offsets: true,
      use_regex: true,
    },
    model: {
      type: "BPE",
      dropout: null,
      unk_token: "[UNK]",
      continuing_subword_prefix: null,
      end_of_word_suffix: null,
      fuse_unk: false,
      byte_fallback: false,
      ignore_merges: false,
      vocab,
      merges:
        mergeFormat === "pairs"
          ? TINY_MERGES
          : TINY_MERGES.map((pair) => pair.join(" ")),
    },
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "tokenizer.json"), JSON.stringify(tokenizer));
  fs.writeFileSync(
    path.join(dir, "tokenizer_config.json"),
    JSON.stringify({
      tokenizer_class: "PreTrainedTokenizerFast",
      clean_up_tokenization_spaces: true,
      cls_token: "[CLS]",
      sep_token: "[SEP]",
      pad_token: "[PAD]",
      unk_token: "[UNK]",
      model_max_length: 8192,
    }),
  );
}
