import { Body, Controller, Get, Header, Headers, Patch, UseGuards } from '@nestjs/common';
import { ConfigurationService } from '../service/configuration.service';
import { requireJson } from './http-request';
import { SessionGuard } from './session.guard';

@Controller('configuration')
@UseGuards(SessionGuard)
export class ConfigurationController {
  constructor(private readonly configuration: ConfigurationService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  read() {
    return this.configuration.read();
  }

  @Patch()
  @Header('Cache-Control', 'no-store')
  update(@Headers('content-type') contentType: string | undefined, @Body() body: unknown) {
    requireJson(contentType);
    return this.configuration.update(body);
  }
}
