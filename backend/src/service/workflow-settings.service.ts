import { Injectable } from '@nestjs/common';
import type { WorkflowSettings } from '../model/workflow';
import { SettingsRepository } from '../persistence/settings.repository';

const DEFAULTS: WorkflowSettings = {
  namingCategories: [], pathMappings: [], cleanupDeleteFiles: false, refreshWaitSeconds: 10,
  notificationAdded: false, notificationCompleted: false,
};

@Injectable()
export class WorkflowSettingsService {
  constructor(private readonly settings: SettingsRepository) {}

  async read(): Promise<WorkflowSettings> {
    const [stored] = await this.settings.read(['workflow']);
    const data = stored?.value as Partial<WorkflowSettings> | undefined;
    return {
      namingCategories: Array.isArray(data?.namingCategories) ? data.namingCategories : DEFAULTS.namingCategories,
      pathMappings: Array.isArray(data?.pathMappings) ? data.pathMappings : DEFAULTS.pathMappings,
      refreshWaitSeconds: typeof data?.refreshWaitSeconds === 'number' ? data.refreshWaitSeconds : DEFAULTS.refreshWaitSeconds,
      cleanupDeleteFiles: data?.cleanupDeleteFiles === true,
      notificationAdded: data?.notificationAdded === true,
      notificationCompleted: data?.notificationCompleted === true,
      notificationAddedInstance: typeof data?.notificationAddedInstance === 'string' ? data.notificationAddedInstance : undefined,
      notificationCompletedInstance: typeof data?.notificationCompletedInstance === 'string' ? data.notificationCompletedInstance : undefined,
    };
  }

  async update(value: Partial<WorkflowSettings>): Promise<WorkflowSettings> {
    if (Object.keys(value).length) await this.settings.merge(new Map([['workflow', value]]));
    return this.read();
  }
}
