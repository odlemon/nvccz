declare module "pdf-parse" {
  interface PdfData {
    numpages: number;
  }

  interface PdfOptions {
    pagerender?: (page: unknown) => Promise<string>;
  }

  function pdfParse(data: Buffer, options?: PdfOptions): Promise<PdfData>;
  export default pdfParse;
}
