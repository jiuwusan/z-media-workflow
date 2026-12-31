import { Body, Controller, Delete, Get, Header, Headers, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { RssDownloadRulesService } from '../service/rss-download-rules.service';
import { requireJson } from '../util/http';

@Controller('rss/download/rules')
export class RssDownloadRulesController {
  /** 注入多规则下载管理服务。 */
  constructor(private readonly rules: RssDownloadRulesService) {}

  /** 按优先级顺序返回全部下载规则。 */
  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.rules.list();
  }

  /** 新建单条下载规则。 */
  @Post()
  @Header('Cache-Control', 'no-store')
  create(@Headers('content-type') contentType: string | undefined, @Body() body: unknown) {
    requireJson(contentType);
    return this.rules.create(body);
  }

  /** 批量保存下载规则优先级排序。 */
  @Put('order')
  @Header('Cache-Control', 'no-store')
  reorder(@Headers('content-type') contentType: string | undefined, @Body() body: unknown) {
    requireJson(contentType);
    return this.rules.reorder(body);
  }

  /** 编辑已保存的单条下载规则。 */
  @Put(':ruleId')
  @Header('Cache-Control', 'no-store')
  update(
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: unknown,
  ) {
    requireJson(contentType);
    return this.rules.update(ruleId, body);
  }

  /** 快速切换单条下载规则的启停状态。 */
  @Patch(':ruleId/state')
  @Header('Cache-Control', 'no-store')
  updateState(
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: unknown,
  ) {
    requireJson(contentType);
    return this.rules.updateState(ruleId, body);
  }

  /** 删除单条下载规则。 */
  @Delete(':ruleId')
  @Header('Cache-Control', 'no-store')
  remove(@Param('ruleId', ParseUUIDPipe) ruleId: string) {
    return this.rules.remove(ruleId);
  }
}
