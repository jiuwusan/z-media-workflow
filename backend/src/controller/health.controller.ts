import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { HealthService } from '../service/health.service';
import { Public } from '../middleware/public-route';

@Public(true)
@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready() {
    const result = await this.health.checkReadiness();
    if (result.status === 'unavailable') {
      throw new ServiceUnavailableException({ message: '依赖服务未就绪', data: result });
    }
    return result;
  }
}
