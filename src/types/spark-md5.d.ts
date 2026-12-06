/**
 * The npm `spark-md5` package ships a UMD build without type information.
 * Only the surface gs-viewer uses is declared here.
 */
declare module "spark-md5" {
  export default class SparkMD5 {
    constructor(hashAsArray?: number[]);
    /** Append UTF-8-ish text content (charCodes are used as bytes). */
    append(content: string): this;
    /** Append a latin-1 binary string (1 char = 1 byte). */
    appendBinary(content: string): this;
    /** Finalize and return the digest (hex by default). */
    end(raw?: boolean): string;
    reset(): this;

    static hash(content: string, raw?: boolean): string;
    static hashBinary(content: string, raw?: boolean): string;
  }
}
