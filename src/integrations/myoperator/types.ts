export interface MyOperatorRawUser {
  user_id?: string | number | null;
  uuid?: string | null;
  company_id?: string | null;
  name?: string | null;
  email?: string | null;
  extension?: string | number | null;
  contact_number?: string | null;
  contact_type?: string | null;
  alternate_number?: string | null;
  role_id?: string | number | null;
  is_active?: string | number | boolean | null;
  is_enabled?: string | number | boolean | null;
  is_available?: string | number | boolean | null;
  [key: string]: unknown;
}

export interface MyOperatorGetUsersResponse {
  status?: string;
  code?: number;
  message?: string;
  page_size?: number;
  total_user?: number;
  data?: MyOperatorRawUser[];
  next_page?: string | number | null;
  prev_page?: string | number | null;
}

export interface MyOperatorRawAgentRef {
  _id?: string | number | null;
  _na?: string | null;
  _em?: string | null;
  _ex?: string | number | null;
  _ct?: string | null;
  _nr?: string | null;
  id?: string | number | null;
  user_id?: string | number | null;
  uuid?: string | null;
  name?: string | null;
  email?: string | null;
  extension?: string | number | null;
  contact?: string | null;
  contact_number?: string | null;
  contact_number_raw?: string | null;
}

export interface MyOperatorRawLogDetail {
  _rr?: MyOperatorRawAgentRef[] | null;
  received_by?: MyOperatorRawAgentRef[] | null;
  _rst?: string | null;
  _did?: string | null;
  _ds?: string | null;
  dial_status?: string | null;
  _su?: string | number | null;
  status?: string | number | null;
  _st?: number | string | null;
  start_time?: number | string | null;
  _et?: number | string | null;
  end_time?: number | string | null;
  _dr?: string | number | null;
  duration?: string | number | null;
  _ac?: string | null;
  action?: string | null;
  _wr?: boolean | null;
  [key: string]: unknown;
}

export interface MyOperatorRawSearchLog {
  _source?: MyOperatorRawSearchLog;
  // Compact AfterCall / Elasticsearch fields
  _ai?: string | number | null;
  _so?: string | number | null;
  _ci?: string | null;
  _cr?: string | null;
  _cm?: string | null;
  _cl?: string | null;
  _cy?: string | null;
  _se?: string | null;
  _ts?: number | string | null;
  _st?: number | string | null;
  _ms?: number | string | null;
  _et?: number | string | null;
  _dr?: string | number | null;
  _drm?: number | string | null;
  _ty?: number | string | null;
  _ev?: number | string | null;
  _fn?: string | null;
  _fu?: string | null;
  _su?: number | string | null;
  _dn?: string | null;
  _di?: string | null;
  _pm?: Array<{ ky?: string; vl?: string }> | null;
  additional_parameters?: Array<{ key?: string; value?: string; ky?: string; vl?: string }> | null;
  _cn?: Array<string | { comment?: string; content?: string }> | null;
  comments?: Array<string | { comment?: string; content?: string }> | null;
  _ld?: MyOperatorRawLogDetail[] | null;
  // Verbose / live /search field names
  allcaller_id?: string | number | null;
  id?: string | number | null;
  unique_id?: string | null;
  call_id?: string | null;
  caller_number?: string | null;
  caller_number_raw?: string | null;
  customer_number?: string | null;
  caller_name?: string | null;
  direction?: string | null;
  event?: string | number | null;
  status?: string | number | null;
  start_time?: number | string | null;
  end_time?: number | string | null;
  duration?: number | string | null;
  filename?: string | null;
  recording_filename?: string | null;
  fileurl?: string | null;
  file_url?: string | null;
  recording_url?: string | null;
  department_name?: string | null;
  disposition?: string | null;
  log_details?: MyOperatorRawLogDetail[] | null;
  [key: string]: unknown;
}

export interface MyOperatorSearchResponse {
  status?: string;
  code?: number;
  message?: string;
  total?: number;
  count?: number;
  data?:
    | MyOperatorRawSearchLog[]
    | {
        total?: number | { value?: number };
        hits?: MyOperatorRawSearchLog[];
        logs?: MyOperatorRawSearchLog[];
      };
  hits?: MyOperatorRawSearchLog[];
}

export interface MyOperatorRecordingLinkResponse {
  status?: string;
  code?: number;
  message?: string;
  url?: string;
}

