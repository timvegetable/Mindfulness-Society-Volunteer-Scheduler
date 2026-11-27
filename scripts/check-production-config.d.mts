export interface WranglerConfigLike {
  compatibility_date?: string;
  vars?: Record<string, string | number | boolean>;
  d1_databases?: ReadonlyArray<{ binding: string; database_id: string }>;
  queues?: { producers?: ReadonlyArray<{ binding: string; queue: string }> };
  services?: ReadonlyArray<{ binding: string; service: string }>;
  assets?: { run_worker_first?: ReadonlyArray<string> };
}

export interface DeployedResourcesLike {
  bindings?: ReadonlyArray<{
    type: string;
    name: string;
    text?: string;
    id?: string;
    queue_name?: string;
    service?: string;
  }>;
  script_runtime?: {
    compatibility_date?: string;
    assets?: { raw_run_worker_first?: ReadonlyArray<string> };
  };
}

export function compareToDeployed(config: WranglerConfigLike, deployed: DeployedResourcesLike): Array<string>;
