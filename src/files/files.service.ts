import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { FileKind } from '@prisma/client';
import type { AuthUser } from '../auth/guards';
import { PrismaService } from '../prisma/prisma.service';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES_PER_USER = 200;

/** Reads the real type from the file's first bytes. The name and type sent by the browser are not trusted. */
function sniff(data: Buffer): string | null {
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}

@Injectable()
export class FilesService {
  constructor(private prisma: PrismaService) {}

  async save(ownerId: string, kind: FileKind, file?: { buffer: Buffer }) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose a file to upload');
    const mimeType = sniff(file.buffer);
    if (!mimeType || (mimeType === 'application/pdf' && kind !== 'verification')) {
      throw new BadRequestException(
        kind === 'verification' ? 'Upload a JPG, PNG, WebP or PDF' : 'Upload a JPG, PNG or WebP image',
      );
    }
    if ((await this.prisma.storedFile.count({ where: { ownerId } })) >= MAX_FILES_PER_USER) {
      throw new BadRequestException('You have reached the upload limit. Delete some files first.');
    }
    const saved = await this.prisma.storedFile.create({
      data: { ownerId, kind, mimeType, size: file.buffer.length, data: file.buffer },
      select: { id: true, mimeType: true, size: true },
    });
    return saved;
  }

  /** Avatars and portfolio photos are public. ID documents open only for their owner and reviewing admins. */
  async read(id: string, viewer: AuthUser | null) {
    const file = await this.prisma.storedFile.findUnique({ where: { id } });
    if (!file) throw new NotFoundException('File not found');
    if (file.kind === 'verification') {
      const reviewer = viewer?.role === 'admin' && ['super_admin', 'support_agent', 'moderator'].includes(viewer.tier ?? '');
      if (!viewer || (viewer.id !== file.ownerId && !reviewer)) throw new NotFoundException('File not found');
    }
    return file;
  }

  /** Confirms the file exists, belongs to this person and is of the right kind before it is linked anywhere. */
  async requireOwn(id: string, ownerId: string, kind: FileKind) {
    const file = await this.prisma.storedFile.findFirst({ where: { id, ownerId, kind }, select: { id: true } });
    if (!file) throw new BadRequestException('Upload the file first');
    return file;
  }

  async remove(id: string | null | undefined, ownerId: string) {
    if (id) await this.prisma.storedFile.deleteMany({ where: { id, ownerId } });
  }
}
