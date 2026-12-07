import { Injectable } from '@nestjs/common';
import { AdministratorRepository } from '../persistence/administrator.repository';
import { hashPassword } from '../util/password';

@Injectable()
export class SetupService {
  private creating = false;

  constructor(private readonly administrators: AdministratorRepository) {}

  isInitialized(): Promise<boolean> {
    return this.administrators.isInitialized();
  }

  async create(username: string, password: string): Promise<'created' | 'initialized' | 'busy'> {
    if (this.creating) {
      return 'busy';
    }
    this.creating = true;
    try {
      if (await this.isInitialized()) {
        return 'initialized';
      }

      const passwordHash = await hashPassword(password);
      return await this.administrators.createInitial(username, passwordHash) ? 'created' : 'initialized';
    } finally {
      this.creating = false;
    }
  }
}
