import { JwtService } from '@nestjs/jwt';
import { OnGatewayConnection, OnGatewayInit, WebSocketGateway } from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import type { AccessPayload } from '../auth/jwt.strategy';
import { allowedOrigins } from '../config';
import { RealtimeService } from '../notifications/realtime.service';
import { PrismaService } from '../prisma/prisma.service';

/** Delivers events to signed-in people. Messages are sent over HTTP; nothing is accepted from the socket. */
@WebSocketGateway({ cors: { origin: allowedOrigins } })
export class ChatGateway implements OnGatewayInit, OnGatewayConnection {
  constructor(private jwt: JwtService, private prisma: PrismaService, private realtime: RealtimeService) {}

  afterInit(server: Server) {
    this.realtime.attach(server);
    server.use((socket, next) => {
      this.authenticate(socket).then(() => next(), () => next(new Error('unauthorized')));
    });
  }

  private async authenticate(socket: Socket) {
    const payload = this.jwt.verify<AccessPayload>(String(socket.handshake.auth?.token ?? ''));
    if (payload.use !== 'access') throw new Error();
    const session = await this.prisma.session.findUnique({
      where: { id: payload.sid }, include: { user: { select: { status: true } } },
    });
    if (!session || session.userId !== payload.sub || session.user.status !== 'active') throw new Error();
    socket.data.userId = payload.sub;
    socket.data.sessionId = payload.sid;
  }

  async handleConnection(socket: Socket) {
    await socket.join([`user:${socket.data.userId}`, `session:${socket.data.sessionId}`]);
  }
}
