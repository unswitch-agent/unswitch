export function passiveOfficeAttachment(bytes: Buffer, ext: string): boolean;
export function officeFileProblem(bytes: Buffer, ext: string): string | null;
export function passivePdfCopy(bytes: Buffer, opensAtPage: boolean): boolean;
export function safeNoteContent(ext: string, content: Buffer | string, isSafeLocalRef?: (value: string) => boolean): boolean;
