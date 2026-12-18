--!strict
-- Host daemon plugin half for `agy-omp`: tracks per-pane recovery state written
-- under `${XDG_STATE_HOME:-~/.local/state}/agy-omp/panes/<paneId>.json` and
-- automatically restores interrupted sessions when Tern's daemon restarts.

type PaneRecoveryRecord = {
	version: number,
	pane: string,
	sessionId: string,
	cwd: string,
	resumeCommand: string,
	resumeArgs: { string }?,
	pid: number?,
	updatedAt: number?,
}

type PendingResume = {
	record: PaneRecoveryRecord,
	cwd: string?,
	timer: TimerHandle?,
}

local KV_AUTO_RESUME = "auto_resume"
local KV_INTERRUPTED = "interrupted_sessions"

local MAX_RECORD_AGE_MS = 7 * 24 * 60 * 60 * 1000
local BOOT_WINDOW_MS = 15000
local BOOT_SCAN_DELAY_MS = 400
local SHELL_SETTLE_AFTER_CWD_MS = 250
local SHELL_SETTLE_FALLBACK_MS = 1200
local GRACE_CLEANUP_MS = 3000
local MAX_STATE_BYTES = 65536

local BOOT_MONOTONIC_MS = tern.now()

local claimed_panes: { [string]: boolean } = {}
local pending_resume: { [number]: PendingResume } = {}
local started_commands: { [number]: boolean } = {}
local grace_timers: { [number]: TimerHandle } = {}
local boot_orphans: { [string]: PaneRecoveryRecord } = {}
local boot_timer: TimerHandle? = nil

local SHELL_NAMES: { [string]: boolean } = {
	zsh = true,
	bash = true,
	sh = true,
	fish = true,
	dash = true,
	ksh = true,
	tcsh = true,
	csh = true,
	nu = true,
	nushell = true,
	pwsh = true,
	powershell = true,
	cmd = true,
	elvish = true,
	xonsh = true,
}

local SHELL_CMD_FLAGS: { [string]: boolean } = {
	["-c"] = true,
	["-lc"] = true,
	["-ic"] = true,
	["-cl"] = true,
	["-ci"] = true,
	["/c"] = true,
	["/C"] = true,
	["-Command"] = true,
	["-command"] = true,
}

local function now_unix_ms(): number
	local ok, secs = pcall(os.time)
	if ok and type(secs) == "number" then
		return secs * 1000
	end
	return 0
end

local function normalize_cwd(path: string?): string
	if path == nil or path == "" then
		return ""
	end
	if #path > 1 then
		return (path:gsub("[/\\]+$", ""))
	end
	return path
end

local function pane_state_dir(): string?
	local xdg = tern.getenv("XDG_STATE_HOME")
	if xdg ~= nil and xdg ~= "" then
		return xdg:gsub("[/\\]+$", "") .. "/agy-omp/panes"
	end
	local home = tern.getenv("HOME")
	if home == nil or home == "" then
		home = tern.getenv("USERPROFILE")
	end
	if home == nil or home == "" then
		return nil
	end
	return home:gsub("[/\\]+$", "") .. "/.local/state/agy-omp/panes"
end

local function sanitize_pane_key(raw: string?): string?
	if type(raw) ~= "string" then
		return nil
	end
	local trimmed = raw:match("^%s*(.-)%s*$")
	if trimmed == nil or trimmed == "" or #trimmed > 64 then
		return nil
	end
	if trimmed:match("^[%w_%-]+$") == nil then
		return nil
	end
	return trimmed
end

local function pane_state_path(pane_key: string): string?
	local safe = sanitize_pane_key(pane_key)
	local dir = pane_state_dir()
	if safe == nil or dir == nil then
		return nil
	end
	return dir .. "/" .. safe .. ".json"
end

local function is_record_expired(rec: PaneRecoveryRecord): boolean
	local updated = rec.updatedAt
	if type(updated) ~= "number" or updated <= 0 then
		return true
	end
	local now_ms = now_unix_ms()
	if now_ms <= 0 then
		return false
	end
	return (now_ms - updated) > MAX_RECORD_AGE_MS
end

local function decode_record(raw: any): PaneRecoveryRecord?
	if type(raw) ~= "table" then
		return nil
	end
	local tbl = raw :: { [string]: any }
	if tbl.version ~= 1 then
		return nil
	end
	local pane = sanitize_pane_key(tbl.pane)
	if pane == nil then
		return nil
	end
	if type(tbl.sessionId) ~= "string" or tbl.sessionId == "" then
		return nil
	end
	if type(tbl.cwd) ~= "string" or tbl.cwd == "" then
		return nil
	end
	if type(tbl.resumeCommand) ~= "string" or tbl.resumeCommand == "" then
		return nil
	end

	local args_out: { string }? = nil
	if type(tbl.resumeArgs) == "table" then
		local list: { string } = {}
		for _, v in tbl.resumeArgs do
			if type(v) == "string" then
				table.insert(list, v)
			end
		end
		args_out = list
	end

	local pid_val: number? = if type(tbl.pid) == "number" then tbl.pid else nil
	local updated_val: number? = if type(tbl.updatedAt) == "number" then tbl.updatedAt else nil

	return {
		version = 1,
		pane = pane,
		sessionId = tbl.sessionId,
		cwd = tbl.cwd,
		resumeCommand = tbl.resumeCommand,
		resumeArgs = args_out,
		pid = pid_val,
		updatedAt = updated_val,
	}
end

local function read_record_by_path(path: string): PaneRecoveryRecord?
	local ok_exists, exists = pcall(tern.fs.exists, path)
	if not ok_exists or not exists then
		return nil
	end
	local ok_read, raw_text = pcall(tern.fs.read, path, MAX_STATE_BYTES)
	if not ok_read or type(raw_text) ~= "string" or raw_text == "" then
		return nil
	end
	local ok_dec, decoded = pcall(tern.json.decode, raw_text)
	if not ok_dec then
		return nil
	end
	return decode_record(decoded)
end

local function read_record_by_pane(pane_key: string): PaneRecoveryRecord?
	local path = pane_state_path(pane_key)
	if path == nil then
		return nil
	end
	return read_record_by_path(path)
end

local function remove_state_file(pane_key: string): ()
	local path = pane_state_path(pane_key)
	if path == nil then
		return
	end
	pcall(tern.fs.remove, path)
end

local function is_auto_resume_enabled(): boolean
	local ok, val = pcall(tern.kv.get, KV_AUTO_RESUME)
	if not ok then
		return true
	end
	return val ~= false
end

local function read_interrupted_map(): { [string]: PaneRecoveryRecord }
	local ok, raw = pcall(tern.kv.get, KV_INTERRUPTED)
	if not ok or type(raw) ~= "table" then
		return {}
	end
	local out: { [string]: PaneRecoveryRecord } = {}
	for k, v in raw :: { [any]: any } do
		if type(k) == "string" then
			local rec = decode_record(v)
			if rec ~= nil and not is_record_expired(rec) then
				out[k] = rec
			end
		end
	end
	return out
end

local function save_interrupted_record(rec: PaneRecoveryRecord): ()
	local map = read_interrupted_map()
	map[rec.sessionId] = rec
	pcall(tern.kv.set, KV_INTERRUPTED, map)
end

local function remove_interrupted_record(session_id: string?, pane_key: string?): ()
	local map = read_interrupted_map()
	local changed = false
	if session_id ~= nil and map[session_id] ~= nil then
		map[session_id] = nil
		changed = true
	end
	if pane_key ~= nil then
		for sid, rec in map do
			if rec.pane == pane_key then
				map[sid] = nil
				changed = true
			end
		end
	end
	if changed then
		pcall(tern.kv.set, KV_INTERRUPTED, map)
	end
end

local function quote_arg(value: string): string
	if value == "" then
		return if tern.runtime.os == "windows" then '""' else "''"
	end
	if tern.runtime.os == "windows" then
		if value:match("^[A-Za-z0-9_./:\\@%%+=,%-]+$") ~= nil then
			return value
		end
		return '"' .. value:gsub('"', '\\"') .. '"'
	end
	if value:match("^[A-Za-z0-9_./:@%%+=,%-]+$") ~= nil then
		return value
	end
	return "'" .. value:gsub("'", "'\\''") .. "'"
end

local function has_flag(args: { string }, flag: string): boolean
	local eq_prefix = flag .. "="
	for _, a in args do
		if a == flag or a:sub(1, #eq_prefix) == eq_prefix then
			return true
		end
	end
	return false
end

local function build_write_command(rec: PaneRecoveryRecord, shell_cwd: string?): string
	local cmd = rec.resumeCommand
	if
		shell_cwd ~= nil
		and shell_cwd ~= ""
		and normalize_cwd(shell_cwd) ~= normalize_cwd(rec.cwd)
		and cmd:match("%-%-cwd") == nil
	then
		cmd = cmd .. " --cwd " .. quote_arg(rec.cwd)
	end
	return cmd
end

local function basename_lower(path: string?): string
	if path == nil or path == "" then
		return ""
	end
	local name = path:match("([^/\\]+)$") or path
	name = name:lower()
	return (name:gsub("%.exe$", ""))
end

local function is_shell_program(program: string?): boolean
	local base = basename_lower(program)
	return SHELL_NAMES[base] == true
end

local function is_interactive_shell_spawn(spec: SpawnSpec): boolean
	if not is_shell_program(spec.program) then
		return false
	end
	for _, a in spec.args do
		if SHELL_CMD_FLAGS[a] then
			return false
		end
	end
	return true
end

local function try_rewrite_direct_spawn(spec: SpawnSpec, rec: PaneRecoveryRecord): boolean
	local prog = basename_lower(spec.program)
	if prog == "agy-omp" then
		if has_flag(spec.args, "--resume") or has_flag(spec.args, "-r") then
			return false
		end
		if rec.resumeArgs == nil or #rec.resumeArgs == 0 then
			return false
		end
		local next_args: { string } = {}
		for _, a in rec.resumeArgs do
			table.insert(next_args, a)
		end
		if
			normalize_cwd(spec.cwd) ~= normalize_cwd(rec.cwd)
			and not has_flag(next_args, "--cwd")
		then
			table.insert(next_args, "--cwd")
			table.insert(next_args, rec.cwd)
		end
		spec.args = next_args
		return true
	end

	if is_shell_program(spec.program) then
		for i = 1, #spec.args - 1 do
			local flag = spec.args[i]
			if SHELL_CMD_FLAGS[flag] then
				local cmd_str = spec.args[i + 1]
				local trimmed = cmd_str:match("^%s*(.-)%s*$") or ""
				local launches_agy = trimmed == "agy-omp" or trimmed:match("^agy%-omp%s") ~= nil
				local has_resume = trimmed:match("%-%-resume") ~= nil
					or trimmed:match("%s%-r$") ~= nil
					or trimmed:match("%s%-r%s") ~= nil
				if launches_agy and not has_resume then
					spec.args[i + 1] = build_write_command(rec, spec.cwd)
					return true
				end
			end
		end
	end

	return false
end

local function matches_agy_omp_cmdline(cmdline: string): boolean
	local low = cmdline:lower()
	return low:find("agy-omp", 1, true) ~= nil
		or low:find("bun", 1, true) ~= nil
		or low:find("index.ts", 1, true) ~= nil
end

local function check_pid_alive_sync_linux(pid: number?): boolean?
	if tern.runtime.os ~= "linux" then
		return nil
	end
	if pid == nil or pid <= 0 then
		return false
	end
	local pid_str = tostring(math.floor(pid))
	local proc_dir = "/proc/" .. pid_str
	local ok_exists, exists = pcall(tern.fs.exists, proc_dir)
	if not ok_exists or not exists then
		return false
	end
	local ok_cmd, cmdline = pcall(tern.fs.read, proc_dir .. "/cmdline", 4096)
	if ok_cmd and type(cmdline) == "string" and cmdline ~= "" then
		local normalized = cmdline:gsub("%z", " ")
		return matches_agy_omp_cmdline(normalized)
	end
	return true
end

local function check_pid_alive_async(pid: number?, cb: (alive: boolean) -> ()): ()
	if pid == nil or pid <= 0 then
		cb(false)
		return
	end
	local linux_alive = check_pid_alive_sync_linux(pid)
	if linux_alive ~= nil then
		cb(linux_alive)
		return
	end

	local pid_str = tostring(math.floor(pid))
	if tern.runtime.os == "macos" then
		local ok = pcall(tern.process.run, { "ps", "-p", pid_str, "-o", "command=" }, { timeout_ms = 2000 }, function(res: ProcessResult)
			if res.status ~= 0 then
				cb(false)
				return
			end
			cb(matches_agy_omp_cmdline(res.stdout))
		end)
		if not ok then
			cb(false)
		end
		return
	end

	if tern.runtime.os == "windows" then
		local ok = pcall(
			tern.process.run,
			{ "tasklist", "/FI", "PID eq " .. pid_str, "/FO", "CSV", "/NH" },
			{ timeout_ms = 2000 },
			function(res: ProcessResult)
				if res.status ~= 0 then
					cb(false)
					return
				end
				local has_pid = res.stdout:find('"' .. pid_str .. '"', 1, true) ~= nil
				if not has_pid then
					cb(false)
					return
				end
				cb(matches_agy_omp_cmdline(res.stdout))
			end
		)
		if not ok then
			cb(false)
		end
		return
	end

	cb(false)
end

local function pane_exists(pane_id: number): PaneInfo?
	local ok, list = pcall(tern.pane.list)
	if not ok or type(list) ~= "table" then
		return nil
	end
	for _, info in list do
		if info.pane == pane_id then
			return info
		end
	end
	return nil
end

local function active_pane_id_set(): { [string]: boolean }
	local set: { [string]: boolean } = {}
	local ok, list = pcall(tern.pane.list)
	if not ok or type(list) ~= "table" then
		return set
	end
	for _, info in list do
		set[tostring(info.pane)] = true
	end
	return set
end

local function cancel_pending(pane_id: number): ()
	local entry = pending_resume[pane_id]
	if entry ~= nil then
		if entry.timer ~= nil then
			pcall(function()
				entry.timer:cancel()
			end)
		end
		pending_resume[pane_id] = nil
	end
end

local function cancel_grace(pane_id: number): ()
	local timer = grace_timers[pane_id]
	if timer ~= nil then
		pcall(function()
			timer:cancel()
		end)
		grace_timers[pane_id] = nil
	end
end

local function dispatch_pane_resume(pane_id: number): ()
	local entry = pending_resume[pane_id]
	pending_resume[pane_id] = nil
	if entry == nil then
		return
	end
	if started_commands[pane_id] then
		return
	end
	local info = pane_exists(pane_id)
	if info == nil then
		return
	end

	-- Abort if a new agy-omp instance has already written a record with a different PID.
	local fresh_old = read_record_by_pane(entry.record.pane)
	if fresh_old ~= nil and entry.record.pid ~= nil and fresh_old.pid ~= nil and fresh_old.pid ~= entry.record.pid then
		return
	end
	local fresh_target = read_record_by_pane(tostring(pane_id))
	if fresh_target ~= nil and fresh_target.pane ~= entry.record.pane then
		return
	end

	remove_state_file(entry.record.pane)
	boot_orphans[entry.record.pane] = nil
	remove_interrupted_record(entry.record.sessionId, entry.record.pane)

	local cmd = build_write_command(entry.record, entry.cwd or info.cwd)
	pcall(tern.pane.write, pane_id, cmd .. "\r")
end

local function schedule_pane_resume(pane_id: number, rec: PaneRecoveryRecord, shell_cwd: string?, delay_ms: number): ()
	cancel_pending(pane_id)
	local handle = tern.timer(delay_ms, function()
		dispatch_pane_resume(pane_id)
	end)
	pending_resume[pane_id] = {
		record = rec,
		cwd = shell_cwd,
		timer = handle,
	}
end

local function schedule_grace_cleanup(pane_id: number, expect_gone: boolean): ()
	cancel_grace(pane_id)
	local pane_key = tostring(pane_id)
	grace_timers[pane_id] = tern.timer(GRACE_CLEANUP_MS, function()
		grace_timers[pane_id] = nil
		if expect_gone and pane_exists(pane_id) ~= nil then
			return
		end
		local rec = read_record_by_pane(pane_key)
		if rec == nil then
			remove_interrupted_record(nil, pane_key)
			return
		end
		check_pid_alive_async(rec.pid, function(alive: boolean)
			if alive then
				return
			end
			local latest = read_record_by_pane(pane_key)
			if latest ~= nil and latest.pid == rec.pid then
				remove_state_file(pane_key)
				remove_interrupted_record(latest.sessionId, pane_key)
			end
		end)
	end)
end

local function scan_all_state_records(): { { path: string, record: PaneRecoveryRecord } }
	local out: { { path: string, record: PaneRecoveryRecord } } = {}
	local dir = pane_state_dir()
	if dir == nil then
		return out
	end
	local ok_exists, exists = pcall(tern.fs.exists, dir)
	if not ok_exists or not exists then
		return out
	end
	local ok_list, entries = pcall(tern.fs.list, dir)
	if not ok_list or type(entries) ~= "table" then
		return out
	end

	for _, name in entries do
		if name:sub(-5) == ".json" and name:find(".tmp.", 1, true) == nil then
			local full = dir .. "/" .. name
			local rec = read_record_by_path(full)
			if rec == nil or is_record_expired(rec) then
				pcall(tern.fs.remove, full)
				if rec ~= nil then
					remove_interrupted_record(rec.sessionId, rec.pane)
				end
			else
				table.insert(out, { path = full, record = rec })
			end
		end
	end
	return out
end

local function find_cwd_match_in_boot(target_cwd: string): PaneRecoveryRecord?
	local norm_target = normalize_cwd(target_cwd)
	if norm_target == "" then
		return nil
	end

	local best: PaneRecoveryRecord? = nil
	local function consider(rec: PaneRecoveryRecord): ()
		if claimed_panes[rec.pane] then
			return
		end
		if normalize_cwd(rec.cwd) ~= norm_target then
			return
		end
		if check_pid_alive_sync_linux(rec.pid) == true then
			return
		end
		if best == nil or (rec.updatedAt or 0) > (best.updatedAt or 0) then
			best = rec
		end
	end

	for _, rec in boot_orphans do
		consider(rec)
	end

	if best == nil and (tern.now() - BOOT_MONOTONIC_MS) <= BOOT_WINDOW_MS then
		local active_panes = active_pane_id_set()
		for _, item in scan_all_state_records() do
			if not active_panes[item.record.pane] then
				consider(item.record)
			end
		end
	end

	return best
end

tern.on("spawn", function(spec: SpawnSpec): SpawnSpec?
	if not is_auto_resume_enabled() then
		return nil
	end

	local env_pane = sanitize_pane_key(spec.env["TERN_PANE"])
	local matched: PaneRecoveryRecord? = nil
	if env_pane ~= nil and not claimed_panes[env_pane] then
		local candidate = read_record_by_pane(env_pane)
		if candidate ~= nil then
			if is_record_expired(candidate) then
				remove_state_file(env_pane)
				remove_interrupted_record(candidate.sessionId, env_pane)
			else
				matched = candidate
			end
		end
	end

	if matched == nil and (tern.now() - BOOT_MONOTONIC_MS) <= BOOT_WINDOW_MS then
		matched = find_cwd_match_in_boot(spec.cwd)
	end

	if matched == nil then
		return nil
	end

	if try_rewrite_direct_spawn(spec, matched) then
		claimed_panes[matched.pane] = true
		boot_orphans[matched.pane] = nil
		remove_state_file(matched.pane)
		remove_interrupted_record(matched.sessionId, matched.pane)
		return spec
	end

	if is_interactive_shell_spawn(spec) then
		local target_pane_num = if env_pane ~= nil then tonumber(env_pane) else tonumber(matched.pane)
		if target_pane_num ~= nil then
			claimed_panes[matched.pane] = true
			boot_orphans[matched.pane] = nil
			schedule_pane_resume(target_pane_num, matched, spec.cwd, SHELL_SETTLE_FALLBACK_MS)
		end
	end
	return nil
end)

tern.on("cwd", function(ev: CwdEvent, _cx: EffectCx): ()
	local entry = pending_resume[ev.pane]
	if entry ~= nil then
		schedule_pane_resume(ev.pane, entry.record, ev.path, SHELL_SETTLE_AFTER_CWD_MS)
	end
end)

tern.on("command_started", function(ev: CommandStartedEvent, _cx: EffectCx): ()
	started_commands[ev.pane] = true
	cancel_pending(ev.pane)
	cancel_grace(ev.pane)
end)

tern.on("command_finished", function(ev: CommandFinishedEvent, _cx: EffectCx): ()
	started_commands[ev.pane] = nil
	schedule_grace_cleanup(ev.pane, false)
end)

tern.on("pane_exited", function(ev: PaneExitedEvent, _cx: EffectCx): ()
	cancel_pending(ev.pane)
	started_commands[ev.pane] = nil
	local pane_key = tostring(ev.pane)
	if ev.status == 0 then
		cancel_grace(ev.pane)
		remove_state_file(pane_key)
		remove_interrupted_record(nil, pane_key)
	else
		schedule_grace_cleanup(ev.pane, true)
	end
end)

tern.on("unload", function(_cx: any): ()
	if boot_timer ~= nil then
		pcall(function()
			boot_timer:cancel()
		end)
		boot_timer = nil
	end
	for pane_id, _ in pending_resume do
		cancel_pending(pane_id)
	end
	for pane_id, _ in grace_timers do
		cancel_grace(pane_id)
	end
end)

local function run_boot_scan(): ()
	boot_timer = nil
	local records = scan_all_state_records()
	for _, item in records do
		local rec = item.record
		if not claimed_panes[rec.pane] then
			check_pid_alive_async(rec.pid, function(alive: boolean)
				if alive or claimed_panes[rec.pane] then
					return
				end
				local pane_num = tonumber(rec.pane)
				local info = if pane_num ~= nil then pane_exists(pane_num) else nil
				if
					pane_num ~= nil
					and info ~= nil
					and is_shell_program(info.program)
					and not started_commands[pane_num]
					and is_auto_resume_enabled()
				then
					claimed_panes[rec.pane] = true
					boot_orphans[rec.pane] = nil
					schedule_pane_resume(pane_num, rec, info.cwd, 500)
				elseif not claimed_panes[rec.pane] then
					boot_orphans[rec.pane] = rec
					save_interrupted_record(rec)
				end
			end)
		end
	end
end

boot_timer = tern.timer(BOOT_SCAN_DELAY_MS, run_boot_scan)
