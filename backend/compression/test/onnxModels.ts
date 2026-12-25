function varint(value: number | bigint): number[] {
  let v = BigInt.asUintN(64, BigInt(value));
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return out;
}

function field(number: number, wireType: number): number[] {
  return varint((number << 3) | wireType);
}

function int(number: number, value: number | bigint): number[] {
  return [...field(number, 0), ...varint(value)];
}

function bytes(number: number, data: number[] | Uint8Array): number[] {
  return [...field(number, 2), ...varint(data.length), ...data];
}

function str(number: number, value: string): number[] {
  return bytes(number, Array.from(Buffer.from(value, "utf8")));
}

const FLOAT = 1;
const INT64 = 7;

function valueInfo(name: string, elemType: number): number[] {
  const shape = [...bytes(1, str(2, "batch")), ...bytes(1, str(2, "sequence"))];
  const tensorType = [...int(1, elemType), ...bytes(2, shape)];
  return [...str(1, name), ...bytes(2, bytes(1, tensorType))];
}

function node(
  opType: string,
  inputs: string[],
  outputs: string[],
  attributes: number[][] = [],
  domain = "",
): number[] {
  return [
    ...inputs.flatMap((input) => str(1, input)),
    ...outputs.flatMap((output) => str(2, output)),
    ...str(3, `${opType}_node`),
    ...str(4, opType),
    ...attributes.flatMap((attribute) => bytes(5, attribute)),
    ...(domain ? str(7, domain) : []),
  ];
}

function intAttribute(name: string, value: number): number[] {
  return [...str(1, name), ...int(3, value), ...int(20, 2)];
}

function int64Scalar(name: string, value: number): number[] {
  const raw = Buffer.alloc(8);
  raw.writeBigInt64LE(BigInt(value));
  return [...int(2, INT64), ...str(8, name), ...bytes(9, raw)];
}

function model(
  nodes: number[][],
  initializers: number[][],
  opsets: [string, number][],
): Uint8Array {
  const graph = [
    ...nodes.flatMap((n) => bytes(1, n)),
    ...str(2, "kompress_test"),
    ...initializers.flatMap((tensor) => bytes(5, tensor)),
    ...bytes(11, valueInfo("input_ids", INT64)),
    ...bytes(11, valueInfo("attention_mask", INT64)),
    ...bytes(12, valueInfo("final_scores", FLOAT)),
  ];
  return Uint8Array.from([
    ...int(1, 8),
    ...str(2, "continue-test"),
    ...bytes(7, graph),
    ...opsets.flatMap(([domain, version]) =>
      bytes(8, [...str(1, domain), ...int(2, version)]),
    ),
  ]);
}

export function thresholdScorerModel(minKeptId: number): Uint8Array {
  return model(
    [
      node("Greater", ["input_ids", "min_id"], ["keep"]),
      node("Cast", ["keep"], ["final_scores"], [intAttribute("to", FLOAT)]),
    ],
    [int64Scalar("min_id", minKeptId - 1)],
    [["", 13]],
  );
}

export function matMulNBitsModel(): Uint8Array {
  return model(
    [
      node("Cast", ["input_ids"], ["as_float"], [intAttribute("to", FLOAT)]),
      node(
        "MatMulNBits",
        ["as_float", "as_float"],
        ["final_scores"],
        [
          intAttribute("K", 1),
          intAttribute("N", 1),
          intAttribute("bits", 8),
          intAttribute("block_size", 32),
        ],
        "com.microsoft",
      ),
    ],
    [],
    [
      ["", 13],
      ["com.microsoft", 1],
    ],
  );
}
