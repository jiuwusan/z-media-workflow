export type DependencyStatus = 'up' | 'down';

export interface ReadinessReport {
  status: 'ok' | 'unavailable';
  dependencies: {
    mariadb: DependencyStatus;
    redis: DependencyStatus;
  };
}
