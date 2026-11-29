import { ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DataSource, QueryFailedError } from 'typeorm';
import { MercadoPago } from './mercado-pago';
import { connectorSchema, parseBilling } from './billing-model';

interface ConnectorRow {
  credentials: Buffer;
  collector_id: string;
  enabled: boolean;
  updated_at: Date;
}
interface Secrets { accessToken: string; signingSecret: string }

@Injectable()
export class BillingConnectorService {
  constructor(private readonly db: DataSource, private readonly config: ConfigService, private readonly mercado: MercadoPago) {}

  private key() {
    const value = this.config.get<string>('BILLING_ENCRYPTION_KEY');
    return value && /^[a-fA-F0-9]{64}$/.test(value) ? Buffer.from(value, 'hex') : undefined;
  }

  private async row() {
    return (await this.db.query<ConnectorRow[]>('SELECT * FROM billing_read_connector()'))[0];
  }

  async publicStatus() {
    const row = await this.row();
    return {
      keyAvailable: Boolean(this.key()),
      connected: Boolean(row?.credentials),
      enabled: Boolean(row?.enabled && this.key()),
      updatedAt: row?.updated_at ?? null,
    };
  }

  async settings(requireEnabled = false) {
    const key = this.key();
    const row = await this.row();
    if (!key || !row || (requireEnabled && !row.enabled)) {
      throw new ServiceUnavailableException('La suscripción en línea todavía no está habilitada.');
    }
    return { ...this.open(row.credentials, key), collector: row.collector_id };
  }

  async save(actor: string, body: unknown) {
    const input = parseBilling(connectorSchema, body);
    const key = this.key();
    if (!key) throw new ServiceUnavailableException('Falta configurar la clave de cifrado en el servidor.');
    const row = await this.row();
    const previous = row ? this.open(row.credentials, key) : undefined;
    const accessToken = input.accessToken ?? previous?.accessToken;
    const signingSecret = input.signingSecret ?? previous?.signingSecret;
    if (!accessToken || !signingSecret) throw new ConflictException('Ingresa el Access Token y la clave de Webhooks.');
    const collector = input.accessToken || input.enabled
      ? (await this.mercado.merchant(accessToken)).id : row?.collector_id;
    if (!collector) throw new ServiceUnavailableException('No se pudo verificar la cuenta de Mercado Pago.');

    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify({ accessToken, signingSecret })), cipher.final()]);
    const credentials = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    try {
      await this.db.transaction(async manager => {
        await manager.query("SELECT set_config('app.user_id',$1,true)", [actor]);
        await manager.query('SELECT billing_set_connector($1,$2,$3,$4)', [actor, credentials, collector, input.enabled]);
      });
    } catch (error) {
      if (error instanceof QueryFailedError && error.driverError?.code === '23514') {
        throw new ConflictException('La cuenta actual todavía tiene suscripciones vinculadas.');
      }
      throw new ServiceUnavailableException('No se pudo guardar el conector.');
    }
    return this.publicStatus();
  }

  private open(credential: Buffer, key: Buffer): Secrets {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, credential.subarray(0, 12));
      decipher.setAuthTag(credential.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(credential.subarray(28)), decipher.final()]).toString('utf8')) as Secrets;
    } catch {
      throw new ServiceUnavailableException('No se pudo abrir la configuración de Mercado Pago.');
    }
  }
}
