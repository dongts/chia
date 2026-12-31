import client from "./client";

export interface ServiceKey {
  id: string;
  name: string;
  key_prefix: string;
  group_id: string;
  user_id: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** `key` is the full secret. The API returns it only here, once. */
export interface ServiceKeyCreated {
  id: string;
  name: string;
  key: string;
  key_prefix: string;
  group_id: string;
  user_id: string;
  member_id: string;
}

export interface AdminGroupOption {
  id: string;
  name: string;
}

export async function listServiceKeys(): Promise<ServiceKey[]> {
  const response = await client.get<ServiceKey[]>("/admin/service-keys");
  return response.data;
}

export async function createServiceKey(data: { name: string; group_id: string }): Promise<ServiceKeyCreated> {
  const response = await client.post<ServiceKeyCreated>("/admin/service-keys", data);
  return response.data;
}

export async function revokeServiceKey(id: string): Promise<void> {
  await client.delete(`/admin/service-keys/${id}`);
}

/** Newest groups first; 200 is the most the API returns in one page. */
export async function listAdminGroups(search?: string): Promise<{ items: AdminGroupOption[]; total: number }> {
  const response = await client.get<{ items: AdminGroupOption[]; total: number }>("/admin/groups", {
    params: { limit: 200, offset: 0, search: search || undefined },
  });
  return response.data;
}
