import { Injectable } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import { Administrator } from './administrator.entity';

const INITIAL_ADMINISTRATOR_ID = 1;

@Injectable()
export class AdministratorRepository {
  constructor(private readonly dataSource: DataSource) {}

  isInitialized(): Promise<boolean> {
    return this.dataSource.getRepository(Administrator).existsBy({ id: INITIAL_ADMINISTRATOR_ID });
  }

  findForLogin(username: string): Promise<Administrator | null> {
    return this.dataSource.getRepository(Administrator).findOne({
      where: { id: INITIAL_ADMINISTRATOR_ID, username },
      select: { username: true, passwordHash: true },
    });
  }

  async createInitial(username: string, passwordHash: string): Promise<boolean> {
    try {
      await this.dataSource.getRepository(Administrator).insert({
        id: INITIAL_ADMINISTRATOR_ID,
        username,
        passwordHash,
      });
      return true;
    } catch (error) {
      if (error instanceof QueryFailedError && error.driverError.code === 'ER_DUP_ENTRY') {
        return false;
      }
      throw error;
    }
  }
}
