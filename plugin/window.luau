--!strict
-- Launches `agy-omp` (OMP-style Tern Surface Protocol UI for Google Antigravity)
-- in a new tab or split at the focused pane's working directory, and provides
-- manual recovery and auto-resume controls for interrupted sessions.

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

local KV_AUTO_RESUME = "auto_resume"
local KV_INTERRUPTED = "interrupted_sessions"
local MAX_RECORD_AGE_MS = 7 * 24 * 60 * 60 * 1000
local MAX_STATE_BYTES = 65536

local function now_unix_ms(): number
	local ok, secs = pcall(os.time)
	if ok and type(secs) == "number" then
		return secs * 1000
	end
	return 0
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

local function collect_interrupted_records(cx: WindowCx): { PaneRecoveryRecord }
	local active_panes: { [string]: boolean } = {}
	for _, pane in cx.session:panes() do
		local prog = (pane.program or ""):lower()
		local run_line = if pane.running ~= nil then pane.running.line:lower() else ""
		if
			prog:find("agy-omp", 1, true) ~= nil
			or prog:find("bun", 1, true) ~= nil
			or run_line:find("agy-omp", 1, true) ~= nil
		then
			active_panes[tostring(pane.pane)] = true
		end
	end

	local by_session: { [string]: PaneRecoveryRecord } = {}
	local function add_candidate(rec: PaneRecoveryRecord): ()
		if is_record_expired(rec) then
			return
		end
		if active_panes[rec.pane] then
			return
		end
		local prev = by_session[rec.sessionId]
		if prev == nil or (rec.updatedAt or 0) > (prev.updatedAt or 0) then
			by_session[rec.sessionId] = rec
		end
	end

	for _, rec in read_interrupted_map() do
		add_candidate(rec)
	end

	local dir = pane_state_dir()
	if dir ~= nil then
		local ok_exists, exists = pcall(tern.fs.exists, dir)
		if ok_exists and exists then
			local ok_list, entries = pcall(tern.fs.list, dir)
			if ok_list and type(entries) == "table" then
				for _, name in entries do
					if name:sub(-5) == ".json" and name:find(".tmp.", 1, true) == nil then
						local ok_read, raw_text = pcall(tern.fs.read, dir .. "/" .. name, MAX_STATE_BYTES)
						if ok_read and type(raw_text) == "string" and raw_text ~= "" then
							local ok_dec, decoded = pcall(tern.json.decode, raw_text)
							if ok_dec then
								local rec = decode_record(decoded)
								if rec ~= nil then
									add_candidate(rec)
								end
							end
						end
					end
				end
			end
		end
	end

	local list: { PaneRecoveryRecord } = {}
	for _, rec in by_session do
		table.insert(list, rec)
	end
	table.sort(list, function(a: PaneRecoveryRecord, b: PaneRecoveryRecord): boolean
		return (a.updatedAt or 0) > (b.updatedAt or 0)
	end)
	return list
end

local function clear_restored_record(rec: PaneRecoveryRecord): ()
	local path = pane_state_path(rec.pane)
	if path ~= nil then
		pcall(tern.fs.remove, path)
	end
	local map = read_interrupted_map()
	if map[rec.sessionId] ~= nil then
		map[rec.sessionId] = nil
		pcall(tern.kv.set, KV_INTERRUPTED, map)
	end
end

local function folder_label(cwd: string): string
	local trimmed = if #cwd > 1 then cwd:gsub("[/\\]+$", "") else cwd
	local base = trimmed:match("([^/\\]+)$")
	if base ~= nil and base ~= "" then
		return base
	end
	return cwd
end

local function short_session_id(sid: string): string
	if #sid <= 12 then
		return sid
	end
	return sid:sub(1, 12)
end

local function focused_cwd(cx: WindowCx): string?
	local id = cx.session:focused()
	if id == nil then
		return nil
	end
	for _, pane in cx.session:panes() do
		if pane.pane == id and pane.cwd ~= nil and pane.cwd ~= "" then
			return pane.cwd
		end
	end
	return nil
end

local function launch_agy_omp(cx: WindowCx, how: "tab" | "right", extra_args: string?)
	local cwd = focused_cwd(cx)
	local cmd = if extra_args ~= nil and extra_args ~= "" then "agy-omp " .. extra_args else "agy-omp"
	local spec: Launch = {
		cwd = cwd,
		command = cmd,
	}

	if how == "right" then
		local focused = cx.session:focused()
		if focused ~= nil then
			local pane = cx.layout:split(focused, "right", spec)
			if pane ~= nil then
				return
			end
		end
	end

	local pane = cx.layout:new_tab(spec)
	if pane == nil then
		cx:toast("error", "Antigravity OMP", "Could not open agy-omp pane")
	end
end

tern.command({
	id = "new_tab",
	title = "New Antigravity (OMP UI) tab",
	icon = "sparkle",
	group = "Antigravity OMP",
	run = function(cx)
		launch_agy_omp(cx, "tab", nil)
	end,
})

tern.command({
	id = "split_right",
	title = "Open Antigravity (OMP UI) beside",
	icon = "sparkle",
	group = "Antigravity OMP",
	run = function(cx)
		launch_agy_omp(cx, "right", nil)
	end,
})

tern.command({
	id = "continue_latest",
	title = "Continue latest Antigravity (OMP UI) session",
	icon = "history",
	group = "Antigravity OMP",
	run = function(cx)
		launch_agy_omp(cx, "tab", "--continue")
	end,
})

tern.command({
	id = "restore_interrupted",
	title = "Restore interrupted Antigravity (OMP UI) sessions",
	icon = "history",
	group = "Antigravity OMP",
	run = function(cx)
		local records = collect_interrupted_records(cx)
		if #records == 0 then
			cx:toast("info", "Antigravity OMP", "No interrupted sessions to restore")
			return
		end

		local items: { PickItem } = {}
		if #records > 1 then
			table.insert(items, {
				label = "Restore all (" .. tostring(#records) .. " sessions)",
				detail = "Open each interrupted session in a new tab",
				icon = "history",
				restore_all = true,
			})
		end

		for _, rec in records do
			local detail_parts: { string } = { short_session_id(rec.sessionId) }
			if rec.updatedAt ~= nil and rec.updatedAt > 0 then
				local ok_ago, ago = pcall(tern.i18n.ago, math.floor(rec.updatedAt / 1000))
				if ok_ago and type(ago) == "string" and ago ~= "" then
					table.insert(detail_parts, ago)
				end
			end
			table.insert(detail_parts, rec.cwd)
			table.insert(items, {
				label = folder_label(rec.cwd),
				detail = table.concat(detail_parts, " · "),
				icon = "sparkle",
				record = rec,
			})
		end

		cx:pick({
			placeholder = "Select interrupted Antigravity session to restore",
			icon = "history",
			action = "Restore",
			items = items,
		}):next(function(chosen: PickItem?, err: string?, next_cx: WindowCx?)
			if err ~= nil or chosen == nil or next_cx == nil then
				return
			end
			local targets: { PaneRecoveryRecord } = {}
			if chosen["restore_all"] == true then
				targets = records
			elseif chosen["record"] ~= nil then
				table.insert(targets, chosen["record"] :: PaneRecoveryRecord)
			end
			local restored = 0
			for _, rec in targets do
				local pane = next_cx.layout:new_tab({
					cwd = rec.cwd,
					command = rec.resumeCommand,
				})
				if pane ~= nil then
					clear_restored_record(rec)
					restored += 1
				else
					next_cx:toast("error", "Antigravity OMP", "Could not restore session " .. short_session_id(rec.sessionId))
				end
			end
			if restored > 1 then
				next_cx:toast("success", "Antigravity OMP", "Restored " .. tostring(restored) .. " interrupted sessions")
			end
		end)
	end,
})

tern.command({
	id = "toggle_auto_resume",
	title = "Toggle Antigravity (OMP UI) auto-resume",
	icon = "history",
	group = "Antigravity OMP",
	run = function(cx)
		local ok_get, val = pcall(tern.kv.get, KV_AUTO_RESUME)
		local current = if ok_get then val ~= false else true
		local next_val = not current
		pcall(tern.kv.set, KV_AUTO_RESUME, next_val)
		cx:toast(
			"info",
			"Antigravity OMP",
			if next_val
				then "Auto-resume on Tern daemon restart enabled"
				else "Auto-resume on Tern daemon restart disabled"
		)
	end,
})
