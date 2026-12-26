import { BadRequestException, Body, Controller, DefaultValuePipe, Get, Header, Headers, Param, ParseIntPipe, Post, Put, Query } from '@nestjs/common';
import { scheduledTaskRunStatuses } from '../model/scheduled-task.model';
import { ScheduledTaskService } from '../service/scheduled-task.service';
import { requireJson } from '../util/http';

const taskKeyPattern = /^[a-z0-9._-]{1,64}$/u;

/** 校验路由中的定时任务标识格式。 */
function readTaskKey(value: string): string {
  const key = value?.trim() ?? '';
  if (!taskKeyPattern.test(key)) throw new BadRequestException('定时任务标识无效');
  return key;
}

@Controller('scheduled-tasks')
export class ScheduledTasksController {
  /** 注入统一调度服务。 */
  constructor(private readonly tasks: ScheduledTaskService) {}

  /** 返回全部周期性业务定时任务的状态、Cron 配置、下次计划时间与最近执行结果。 */
  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.tasks.listTasks();
  }

  /** 实时校验标准 5 位 Cron 表达式并预览未来若干次预计执行时间。 */
  @Post('cron/preview')
  @Header('Cache-Control', 'no-store')
  previewCron(
    @Headers('content-type') contentType: string | undefined,
    @Body() body?: { cron?: unknown; count?: unknown },
  ) {
    requireJson(contentType);
    return this.tasks.previewCron(body?.cron, body?.count);
  }

  /** 更新指定业务定时任务的启用开关与标准 5 位 Cron，落库后立即重新排程。 */
  @Put(':taskKey')
  @Header('Cache-Control', 'no-store')
  update(
    @Param('taskKey') taskKey: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body?: { enabled?: unknown; cron?: unknown },
  ) {
    requireJson(contentType);
    return this.tasks.updateTask(readTaskKey(taskKey), body);
  }

  /** 手动立即触发一次指定业务定时任务，异步运行并立即返回执行记录 ID。 */
  @Post(':taskKey/run')
  @Header('Cache-Control', 'no-store')
  runNow(
    @Param('taskKey') taskKey: string,
    @Headers('content-type') contentType: string | undefined,
  ) {
    requireJson(contentType);
    return this.tasks.triggerNow(readTaskKey(taskKey));
  }

  /** 按可选执行状态分页查询指定定时任务的近 7 天执行历史。 */
  @Get(':taskKey/runs')
  @Header('Cache-Control', 'no-store')
  runs(
    @Param('taskKey') taskKey: string,
    @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @Query('status') status?: unknown,
  ) {
    const filter = scheduledTaskRunStatuses.find(value => value === status);
    if (status !== undefined && !filter) throw new BadRequestException('执行状态筛选参数无效');
    return this.tasks.listRuns(readTaskKey(taskKey), offset, limit, filter);
  }
}
