import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { HealthService } from '../service/health.service';

@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get('live')
  liveness() {
    return { status: 'ok' };
  }

  @Get()
  async readiness() {
    const result = await this.health.readiness();
    if (result.status === 'unavailable') {
      throw new ServiceUnavailableException(result);
    }

    return result;
  }
}
