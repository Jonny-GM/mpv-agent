local mp = require("mp")
local msg = require("mp.msg")
local options = require("mp.options")
local utils = require("mp.utils")
local assdraw = require("mp.assdraw")

local opts = {
    enabled = "yes",
    backend = "none",
    agent_access = "restricted",
    mpv_access = "guarded",
    custom_command = "",
    timeout_sec = "",
    openai_model = "gpt-5.4-mini",
    openai_base_url = "https://api.openai.com/v1",
    openai_api_key_env = "OPENAI_API_KEY",
    max_actions = "",
    key_toggle = "Ctrl+a",
    key_stop = "Ctrl+s",
    key_copy = "Ctrl+c",
    key_copy_transcript = "Ctrl+Shift+c",
    key_approve = "Ctrl+ENTER",
    key_deny = "Ctrl+ESC",
}

options.read_options(opts, "mpv-agent")

local unpack_args = table.unpack or unpack
local request_counter = 0
local session_file = os.tmpname()
local helper_server_started = false
local active_tool_requests = {}
local request_state = {
    id = nil,
    started_at = nil,
    stopping = false,
    timer = nil,
}
local provider_init_in_progress = false
local provider_init_complete = false
local max_tool_result_bytes = 16 * 1024
local active_gui_tools = {}
local active_approval = nil
local submit_prompt
local cancel_active_request
local resolve_active_approval
local show_approval

local gui = {
    open = false,
    background_overlay = mp.create_osd_overlay("ass-events"),
    overlay = mp.create_osd_overlay("ass-events"),
    entries = {},
    next_entry_id = 1,
    draft = "",
    cursor = 1,
    composer_first_line = 1,
    history = {},
    history_position = 1,
    history_draft = "",
    ime_was_enabled = false,
    scroll = 0,
    max_scroll = 0,
    scroll_step = 25,
    viewport_height = 0,
    content_height = 0,
    preserve_scroll = false,
    selected_id = nil,
    new_activity = false,
    hitboxes = {},
    progress_id = nil,
    notice = nil,
    notice_timer = nil,
    bindings = {},
    selection_bindings = {},
    busy_bindings = {},
    approval_bindings = {},
}

local allowed_actions = {
    "set_property",
    "command",
    "show_osd",
}

local property_specs = {
    ["sid"] = { kind = "track", track_type = "sub" },
    ["secondary-sid"] = { kind = "track", track_type = "sub" },
    ["aid"] = { kind = "track", track_type = "audio" },
    ["pause"] = { kind = "boolean" },
    ["mute"] = { kind = "boolean" },
    ["speed"] = { kind = "number", min = 0.1, max = 10 },
    ["sub-delay"] = { kind = "number", min = -60, max = 60 },
    ["secondary-sub-delay"] = { kind = "number", min = -60, max = 60 },
    ["volume"] = { kind = "number", min = 0, max = 130 },
}

local command_specs = {
    ["seek"] = true,
    ["cycle"] = true,
    ["playlist-next"] = true,
    ["playlist-prev"] = true,
    ["sub-add"] = true,
}

local guarded_commands = {
    ["run"] = true,
    ["subprocess"] = true,
    ["load-script"] = true,
    ["loadfile"] = true,
    ["loadlist"] = true,
    ["load-config-file"] = true,
    ["apply-profile"] = true,
    ["dump-cache"] = true,
    ["ab-loop-dump-cache"] = true,
    ["screenshot"] = true,
    ["screenshot-to-file"] = true,
    ["script-message"] = true,
    ["script-message-to"] = true,
    ["write-watch-later-config"] = true,
    ["overlay-add"] = true,
    ["audio-add"] = true,
    ["video-add"] = true,
    ["vf"] = true,
    ["af"] = true,
}

local guarded_properties = {
    ["input-ipc-server"] = true,
    ["scripts"] = true,
    ["script-opts"] = true,
    ["load-scripts"] = true,
    ["stream-record"] = true,
    ["screenshot-directory"] = true,
    ["watch-later-directory"] = true,
    ["watch-history-path"] = true,
    ["log-file"] = true,
    ["audio-file"] = true,
    ["sub-file"] = true,
    ["external-files"] = true,
    ["cover-art-files"] = true,
    ["cookies-file"] = true,
    ["cache-dir"] = true,
    ["icc-profile"] = true,
    ["glsl-shaders"] = true,
    ["vf"] = true,
    ["af"] = true,
}

local function enabled()
    return opts.enabled == "yes"
end

local function utf8_chars(value)
    local chars = {}
    for char in tostring(value or ""):gmatch("[%z\1-\127\194-\244][\128-\191]*") do
        chars[#chars + 1] = char
    end
    return chars
end

local function bounded_text(value, maximum)
    local text = tostring(value or "")
    maximum = maximum or 4000
    local chars = utf8_chars(text)
    if #chars > maximum then
        return table.concat(chars, "", 1, maximum - 1) .. "…"
    end
    return text
end

local function trim(value)
    return tostring(value or ""):match("^%s*(.-)%s*$")
end

local function shortcut_enabled(value)
    local key = trim(value)
    return key ~= "" and string.lower(key) ~= "none"
end

local function shortcut_label(value)
    local labels = {
        CTRL = "Ctrl",
        SHIFT = "Shift",
        ALT = "Alt",
        META = "Meta",
        ENTER = "Enter",
        ESC = "Esc",
    }
    local parts = {}
    for part in trim(value):gmatch("[^+]+") do
        local upper = string.upper(part)
        parts[#parts + 1] = labels[upper] or (#part == 1 and upper or part)
    end
    return table.concat(parts, "+")
end

local function ass_escape(value)
    local text = tostring(value or "")
    local ok, escaped = pcall(mp.command_native, { "escape-ass", text })
    if ok and type(escaped) == "string" then
        return escaped
    end
    return text:gsub("\\", "\\\\"):gsub("{", "\\{"):gsub("}", "\\}")
end

local function gui_backend_label()
    local labels = {
        ["none"] = "No backend",
        ["codex"] = "Codex",
        ["claude"] = "Claude",
        ["opencode"] = "OpenCode",
        ["openai-api"] = "OpenAI API",
        ["custom-action"] = "Custom action",
    }
    return labels[opts.backend] or tostring(opts.backend)
end

local function gui_access_label()
    local parts = {}
    if opts.backend == "codex" or opts.backend == "claude" or opts.backend == "opencode" then
        parts[#parts + 1] = "Agent " .. (opts.agent_access == "unrestricted" and "unrestricted" or "restricted")
    end
    parts[#parts + 1] = "MPV " .. tostring(opts.mpv_access)
    return table.concat(parts, " · ")
end

local function next_utf8(value, position)
    local text = tostring(value or "")
    if position > #text then
        return position
    end
    repeat
        position = position + 1
    until position > #text or text:byte(position) < 0x80 or text:byte(position) > 0xbf
    return position
end

local function previous_utf8(value, position)
    local text = tostring(value or "")
    if position <= 1 then
        return position
    end
    repeat
        position = position - 1
    until position <= 1 or text:byte(position) < 0x80 or text:byte(position) > 0xbf
    return position
end

local function utf8_cursor_index(value, byte_position)
    local position = 1
    local index = 0
    local text = tostring(value or "")
    while position < byte_position and position <= #text do
        position = next_utf8(text, position)
        index = index + 1
    end
    return index
end

local function utf8_byte_position(value, character_index)
    local position = 1
    local remaining = math.max(0, tonumber(character_index) or 0)
    local text = tostring(value or "")
    while remaining > 0 and position <= #text do
        position = next_utf8(text, position)
        remaining = remaining - 1
    end
    return position
end

local function wrap_line(value, maximum)
    local chars = utf8_chars(value)
    if #chars == 0 then
        return { "" }
    end
    local lines = {}
    local position = 1
    while position <= #chars do
        local last = math.min(position + maximum - 1, #chars)
        if last < #chars then
            for index = last, position + math.floor(maximum / 2), -1 do
                if chars[index]:match("%s") then
                    last = index - 1
                    break
                end
            end
        end
        lines[#lines + 1] = table.concat(chars, "", position, last)
        position = last + 1
        while position <= #chars and chars[position]:match("%s") do
            position = position + 1
        end
    end
    return lines
end

local function wrap_text(value, maximum)
    local lines = {}
    local text = tostring(value or ""):gsub("\r\n", "\n"):gsub("\r", "\n")
    if text == "" then
        return { "" }
    end
    for line in (text .. "\n"):gmatch("(.-)\n") do
        for _, wrapped in ipairs(wrap_line(line, maximum)) do
            lines[#lines + 1] = wrapped
        end
    end
    return lines
end

local function gui_composer_layout(value, cursor, maximum)
    local chars = utf8_chars(value)
    local lines = {}
    local position = 1
    local function append_line(first, last, start_index, end_index)
        lines[#lines + 1] = {
            chars = first <= last and { unpack_args(chars, first, last) } or {},
            start_index = start_index,
            end_index = end_index,
        }
    end

    if #chars == 0 then
        append_line(1, 0, 0, 0)
    else
        while position <= #chars do
            local limit = math.min(position + maximum - 1, #chars)
            local newline
            for index = position, limit do
                if chars[index] == "\n" then
                    newline = index
                    break
                end
            end
            if newline then
                append_line(position, newline - 1, position - 1, newline - 1)
                position = newline + 1
                if newline == #chars then
                    append_line(position, position - 1, newline, newline)
                end
            elseif limit < #chars then
                local last = limit
                for index = limit, position + math.floor(maximum / 2), -1 do
                    if chars[index]:match("%s") then
                        last = index
                        break
                    end
                end
                append_line(position, last, position - 1, last)
                position = last + 1
            else
                append_line(position, #chars, position - 1, #chars)
                position = #chars + 1
            end
        end
    end

    local cursor_index = utf8_cursor_index(value, cursor)
    local cursor_line = #lines
    for index = #lines, 1, -1 do
        if lines[index].start_index == cursor_index then
            cursor_line = index
            break
        end
        if cursor_index >= lines[index].start_index and cursor_index <= lines[index].end_index then
            cursor_line = index
            break
        end
    end
    local line = lines[cursor_line]
    local cursor_column = math.max(0, math.min(#line.chars, cursor_index - line.start_index))
    return lines, cursor_line, cursor_column
end

local function gui_entry_label(kind)
    return ({
        user = "You",
        assistant = "Agent",
        progress = "Working",
        tool = "Action",
        error = "Error",
        system = "System",
        approval = "Approval",
    })[kind] or "mpv-agent"
end

local function gui_entry_color(kind)
    return ({
        user = "&HFFD28A&",
        assistant = "&HD8F4D8&",
        progress = "&HAAAAAA&",
        tool = "&HDBC38B&",
        error = "&H7A77F2&",
        system = "&H999999&",
        approval = "&H77C8FF&",
    })[kind] or "&HFFFFFF&"
end

local function gui_find_entry(id)
    for index, entry in ipairs(gui.entries) do
        if entry.id == id then
            return entry, index
        end
    end
    return nil, nil
end

local function gui_remove_progress()
    if not gui.progress_id then
        return
    end
    if gui.scroll > 0 then
        gui.preserve_scroll = true
    end
    local _, index = gui_find_entry(gui.progress_id)
    if index then
        table.remove(gui.entries, index)
    end
    gui.progress_id = nil
end

local function gui_trim_entries()
    local completed = 0
    for _, entry in ipairs(gui.entries) do
        if not entry.transient then
            completed = completed + 1
        end
    end
    while completed > 200 do
        local removed = false
        for index, entry in ipairs(gui.entries) do
            if not entry.transient and entry.request_id ~= request_state.id then
                if gui.selected_id == entry.id then
                    gui.selected_id = nil
                end
                table.remove(gui.entries, index)
                completed = completed - 1
                removed = true
                break
            end
        end
        if not removed then
            break
        end
    end
end

local function gui_draw_rect(ass, x1, y1, x2, y2, color, alpha)
    ass:new_event()
    ass:an(7)
    ass:pos(0, 0)
    ass:append("{\\bord0\\shad0\\1c" .. color .. "\\1a&H" .. alpha .. "&}")
    ass:draw_start()
    ass:rect_cw(x1, y1, x2, y2)
    ass:draw_stop()
end

local function gui_osc_bottom_margin(height)
    local margins = mp.get_property_native("user-data/osc/margins", {})
    if type(margins) ~= "table" then
        return 0
    end
    local bottom = tonumber(margins.b) or 0
    return math.max(0, math.min(height, bottom * height))
end

local function gui_render_header(ass, panel_x, panel_y, panel_width, header_height, padding, scale)
    local header = "MPV Agent · " .. gui_backend_label()
    local access = gui_access_label()
    if access then
        header = header .. " · " .. access
    end
    if gui.notice then
        header = header .. "     " .. gui.notice
    end
    ass:new_event()
    ass:an(7)
    ass:pos(panel_x + padding, panel_y + 13 * scale)
    ass:append("{\\fs" .. tostring(math.floor(22 * scale)) .. "\\b1\\bord0\\shad0\\1c&HFFFFFF&}"
        .. ass_escape(header))
    ass:new_event()
    ass:an(9)
    ass:pos(panel_x + panel_width - padding, panel_y + 13 * scale)
    local close_label = "Close"
    if shortcut_enabled(opts.key_toggle) then
        close_label = close_label .. " · " .. shortcut_label(opts.key_toggle)
    end
    ass:append("{\\fs" .. tostring(math.floor(16 * scale))
        .. "\\b1\\bord0\\shad0\\1c&HBBBBBB&}" .. ass_escape(close_label) .. "  ×")

    if request_state.id then
        ass:new_event()
        ass:an(9)
        ass:pos(panel_x + panel_width - 175 * scale, panel_y + 14 * scale)
        local stop_label = "Stop"
        if shortcut_enabled(opts.key_stop) then
            stop_label = stop_label .. " · " .. shortcut_label(opts.key_stop)
        end
        ass:append("{\\fs" .. tostring(math.floor(17 * scale)) .. "\\b1\\bord0\\shad0\\1c&H77C8FF&}"
            .. (request_state.stopping and "Stopping…" or ass_escape(stop_label)))
    end

    gui.hitboxes = {
        { kind = "close", x1 = panel_x + panel_width - 165 * scale, y1 = panel_y,
            x2 = panel_x + panel_width, y2 = panel_y + header_height },
    }
    if request_state.id and not request_state.stopping then
        gui.hitboxes[#gui.hitboxes + 1] = {
            kind = "stop",
            x1 = panel_x + panel_width - 315 * scale,
            y1 = panel_y,
            x2 = panel_x + panel_width - 165 * scale,
            y2 = panel_y + header_height,
        }
    end

    if gui.selected_id then
        ass:new_event()
        ass:an(9)
        ass:pos(panel_x + panel_width - 55 * scale, panel_y + header_height + 8 * scale)
        ass:append("{\\fs" .. tostring(math.floor(16 * scale)) .. "\\bord0\\shad0\\1c&HBBBBBB&}[Copy]")
        gui.hitboxes[#gui.hitboxes + 1] = {
            kind = "copy",
            x1 = panel_x + panel_width - 125 * scale,
            y1 = panel_y + header_height,
            x2 = panel_x + panel_width - padding,
            y2 = panel_y + header_height + 32 * scale,
        }
    end
end

local function gui_display_entries()
    local entries = {}
    local progress_entry
    for _, entry in ipairs(gui.entries) do
        if entry.id == gui.progress_id then
            progress_entry = entry
        else
            entries[#entries + 1] = entry
        end
    end
    if progress_entry then
        entries[#entries + 1] = progress_entry
    end
    return entries
end

local function gui_layout_entries(maximum_chars, line_height, label_height, entry_gap)
    local layouts = {}
    local content_height = 0
    for _, entry in ipairs(gui_display_entries()) do
        local lines = wrap_text(entry.text, maximum_chars)
        local entry_height = label_height + #lines * line_height
        layouts[#layouts + 1] = {
            entry = entry,
            lines = lines,
            top = content_height,
            height = entry_height,
        }
        content_height = content_height + entry_height + entry_gap
    end
    if #layouts > 0 then
        content_height = content_height - entry_gap
    end
    return layouts, content_height
end

local function gui_render_transcript(ass, panel_x, panel_width, body_top, body_bottom,
        padding, scale, line_height, maximum_chars)
    local viewport_top = body_top + padding
    local viewport_bottom = body_bottom - padding
    local viewport_height = math.max(1, viewport_bottom - viewport_top)
    local entry_gap = 5 * scale
    local label_height = 22 * scale
    local layouts, content_height = gui_layout_entries(maximum_chars, line_height, label_height, entry_gap)

    if gui.preserve_scroll and gui.scroll > 0 then
        gui.scroll = gui.scroll + (content_height - gui.content_height)
        gui.preserve_scroll = false
    end
    gui.content_height = content_height
    gui.viewport_height = viewport_height
    gui.scroll_step = line_height
    gui.max_scroll = math.max(0, content_height - viewport_height)
    gui.scroll = math.max(0, math.min(gui.max_scroll, gui.scroll))

    local content_top = viewport_bottom - content_height + gui.scroll
    local clip = "\\clip(" .. tostring(math.floor(panel_x + padding / 2))
        .. "," .. tostring(math.floor(viewport_top))
        .. "," .. tostring(math.floor(panel_x + panel_width - padding / 2))
        .. "," .. tostring(math.floor(viewport_bottom)) .. ")"
    for _, layout in ipairs(layouts) do
        local entry = layout.entry
        local top = content_top + layout.top
        local bottom = top + layout.height
        if bottom >= viewport_top and top <= viewport_bottom then
            local visible_top = math.max(top, viewport_top)
            local visible_bottom = math.min(bottom, viewport_bottom)
            if gui.selected_id == entry.id then
                gui_draw_rect(ass, panel_x + padding / 2, visible_top,
                    panel_x + panel_width - padding / 2, visible_bottom, "&H343434&", "20")
            end
            ass:new_event()
            ass:an(7)
            ass:pos(panel_x + padding, top)
            local entry_label = gui_entry_label(entry.kind)
            if entry.kind == "progress" and request_state.started_at then
                entry_label = (request_state.stopping and "Stopping" or "Working")
                    .. " · " .. tostring(math.floor(mp.get_time() - request_state.started_at)) .. "s"
            end
            local label_size = entry.kind == "progress" and 19 or 16
            ass:append("{" .. clip .. "\\fs" .. tostring(math.floor(label_size * scale))
                .. "\\b1\\bord0\\shad0\\1c" .. gui_entry_color(entry.kind) .. "}"
                .. ass_escape(entry_label))
            for line_index, line in ipairs(layout.lines) do
                ass:new_event()
                ass:an(7)
                ass:pos(panel_x + padding, top + label_height + (line_index - 1) * line_height)
                ass:append("{" .. clip .. "\\fs" .. tostring(math.floor(21 * scale))
                    .. "\\bord0.7\\shad0\\1c&HFFFFFF&}" .. ass_escape(line))
            end
            gui.hitboxes[#gui.hitboxes + 1] = {
                kind = "entry",
                entry_id = entry.id,
                x1 = panel_x + padding / 2,
                y1 = visible_top,
                x2 = panel_x + panel_width - padding / 2,
                y2 = visible_bottom,
            }
        end
    end

    if gui.max_scroll > 0 then
        local track_width = 4 * scale
        local track_x2 = panel_x + panel_width - 7 * scale
        local track_x1 = track_x2 - track_width
        local thumb_height = math.max(24 * scale, viewport_height * viewport_height / content_height)
        local travel = viewport_height - thumb_height
        local thumb_top = viewport_top + travel * (1 - gui.scroll / gui.max_scroll)
        gui_draw_rect(ass, track_x1, viewport_top, track_x2, viewport_bottom, "&H555555&", "70")
        gui_draw_rect(ass, track_x1, thumb_top, track_x2, thumb_top + thumb_height, "&HBBBBBB&", "18")
        gui.hitboxes[#gui.hitboxes + 1] = {
            kind = "scrollbar",
            x1 = track_x1 - 5 * scale,
            y1 = viewport_top,
            x2 = track_x2 + 5 * scale,
            y2 = viewport_bottom,
            thumb_y1 = thumb_top,
            thumb_y2 = thumb_top + thumb_height,
        }
    end
end

local function gui_render_composer(ass, lines, cursor_line, cursor_column, first_line,
        panel_x, panel_width, body_bottom, panel_bottom, padding, scale, line_height)
    local visible_lines = math.min(4, #lines)
    local text_x = panel_x + padding + 18 * scale
    local text_top = body_bottom + 8 * scale
    local clip = "\\clip(" .. tostring(math.floor(text_x - 2 * scale))
        .. "," .. tostring(math.floor(text_top - 2 * scale))
        .. "," .. tostring(math.floor(panel_x + panel_width - padding))
        .. "," .. tostring(math.floor(text_top + visible_lines * line_height + 2 * scale)) .. ")"

    ass:new_event()
    ass:an(7)
    ass:pos(panel_x + padding, text_top)
    ass:append("{\\fs" .. tostring(math.floor(26 * scale))
        .. "\\b1\\bord0\\shad0\\1c&H77C8FF&}›")

    local last_line = math.min(#lines, first_line + visible_lines - 1)
    for line_index = first_line, last_line do
        local line = lines[line_index]
        local before = line.chars
        local after = {}
        if line_index == cursor_line then
            before = cursor_column > 0 and { unpack_args(line.chars, 1, cursor_column) } or {}
            after = cursor_column < #line.chars
                and { unpack_args(line.chars, cursor_column + 1, #line.chars) } or {}
        end
        ass:new_event()
        ass:an(7)
        ass:pos(text_x, text_top + (line_index - first_line) * line_height)
        local style = "{" .. clip .. "\\fs" .. tostring(math.floor(21 * scale))
            .. "\\bord0.7\\shad0\\1c&HFFFFFF&}"
        ass:append(style .. ass_escape(table.concat(before)))
        if line_index == cursor_line then
            local cursor_height = math.floor(21 * scale * 8)
            ass:append("{\\r\\blur0\\3c&HFFFFFF&\\xbord0.5\\ybord0\\xshad0\\yshad0"
                .. "\\p4\\pbo24}m 0 0 l 1 0 l 1 " .. tostring(cursor_height)
                .. " l 0 " .. tostring(cursor_height) .. "{\\p0}")
            ass:append(style .. ass_escape(table.concat(after)))
        end
    end

    if #lines > visible_lines then
        local track_x2 = panel_x + panel_width - 8 * scale
        local track_x1 = track_x2 - 3 * scale
        local track_top = text_top
        local track_bottom = text_top + visible_lines * line_height - 3 * scale
        local track_height = track_bottom - track_top
        local thumb_height = math.max(12 * scale, track_height * visible_lines / #lines)
        local travel = track_height - thumb_height
        local maximum_first = math.max(1, #lines - visible_lines + 1)
        local progress = maximum_first == 1 and 0 or (first_line - 1) / (maximum_first - 1)
        local thumb_top = track_top + travel * progress
        gui_draw_rect(ass, track_x1, track_top, track_x2, track_bottom, "&H555555&", "70")
        gui_draw_rect(ass, track_x1, thumb_top, track_x2, thumb_top + thumb_height, "&HBBBBBB&", "18")
    end

    gui.hitboxes[#gui.hitboxes + 1] = {
        kind = "composer",
        x1 = panel_x,
        y1 = body_bottom,
        x2 = panel_x + panel_width,
        y2 = panel_bottom,
    }
end

local function gui_render_approval(ass, panel_x, panel_width, panel_bottom, body_top, padding, scale)
    if not active_approval then
        return
    end
    local modal_width = math.min(panel_width - padding * 2, 620 * scale)
    local modal_height = math.min(230 * scale, panel_bottom - body_top - padding * 2)
    local modal_x = panel_x + (panel_width - modal_width) / 2
    local modal_y = body_top + (panel_bottom - body_top - modal_height) / 2
    gui_draw_rect(ass, panel_x, body_top, panel_x + panel_width, panel_bottom, "&H101010&", "58")
    gui_draw_rect(ass, modal_x, modal_y, modal_x + modal_width, modal_y + modal_height, "&H292929&", "00")
    ass:new_event()
    ass:an(7)
    ass:pos(modal_x + 18 * scale, modal_y + 16 * scale)
    ass:append("{\\fs" .. tostring(math.floor(20 * scale)) .. "\\b1\\bord0\\shad0\\1c&H77C8FF&}"
        .. ass_escape(active_approval.title or "Approval required"))

    local approval_text = active_approval.summary or "The agent requested additional access."
    if active_approval.details and active_approval.details ~= "" then
        approval_text = approval_text .. "\n" .. active_approval.details
    end
    local modal_chars = math.max(24, math.floor((modal_width - 36 * scale) / (9 * scale)))
    local approval_lines = wrap_text(approval_text, modal_chars)
    local maximum_lines = math.max(2, math.floor((modal_height - 105 * scale) / (22 * scale)))
    for line_index = 1, math.min(#approval_lines, maximum_lines) do
        local line = approval_lines[line_index]
        if line_index == maximum_lines and #approval_lines > maximum_lines then
            line = bounded_text(line, math.max(4, modal_chars - 1)) .. "…"
        end
        ass:new_event()
        ass:an(7)
        ass:pos(modal_x + 18 * scale, modal_y + (48 + (line_index - 1) * 22) * scale)
        ass:append("{\\fs" .. tostring(math.floor(17 * scale)) .. "\\bord0.7\\shad0\\1c&HFFFFFF&}"
            .. ass_escape(line))
    end
    local approve_selected = active_approval.choice == "approve"
    gui_draw_rect(ass, modal_x + 10 * scale, modal_y + modal_height - 52 * scale,
        modal_x + 188 * scale, modal_y + modal_height - 7 * scale,
        approve_selected and "&H315E3D&" or "&H292929&", approve_selected and "10" or "00")
    gui_draw_rect(ass, modal_x + 190 * scale, modal_y + modal_height - 52 * scale,
        modal_x + 308 * scale, modal_y + modal_height - 7 * scale,
        approve_selected and "&H292929&" or "&H51402F&", approve_selected and "00" or "10")
    ass:new_event()
    ass:an(1)
    ass:pos(modal_x + 18 * scale, modal_y + modal_height - 18 * scale)
    ass:append("{\\fs" .. tostring(math.floor(18 * scale)) .. "\\b1\\bord0\\shad0\\1c&H8FE3A1&}"
        .. (approve_selected and "▶ " or "  ") .. "Approve once")
    ass:new_event()
    ass:an(1)
    ass:pos(modal_x + 205 * scale, modal_y + modal_height - 18 * scale)
    ass:append("{\\fs" .. tostring(math.floor(18 * scale)) .. "\\b1\\bord0\\shad0\\1c&H7A77F2&}"
        .. (approve_selected and "  " or "▶ ") .. "Deny")
    ass:new_event()
    ass:an(3)
    ass:pos(modal_x + modal_width - 15 * scale, modal_y + modal_height - 20 * scale)
    local approval_hint = "Tab/←/→ Select · Enter Confirm"
    if shortcut_enabled(opts.key_deny) then
        approval_hint = approval_hint .. " · " .. shortcut_label(opts.key_deny) .. " Deny"
    end
    ass:append("{\\fs" .. tostring(math.floor(13 * scale))
        .. "\\bord0\\shad0\\1c&HAAAAAA&}" .. ass_escape(approval_hint))
    gui.hitboxes[#gui.hitboxes + 1] = {
        kind = "approve",
        x1 = modal_x,
        y1 = modal_y + modal_height - 55 * scale,
        x2 = modal_x + 190 * scale,
        y2 = modal_y + modal_height,
    }
    gui.hitboxes[#gui.hitboxes + 1] = {
        kind = "deny",
        x1 = modal_x + 190 * scale,
        y1 = modal_y + modal_height - 55 * scale,
        x2 = modal_x + 310 * scale,
        y2 = modal_y + modal_height,
    }
end

local function gui_render()
    if not gui.open then
        gui.background_overlay.data = ""
        gui.background_overlay:update()
        gui.overlay.data = ""
        gui.overlay:update()
        gui.hitboxes = {}
        return
    end

    local width, height = mp.get_osd_size()
    if not width or not height or width <= 0 or height <= 0 then
        return
    end

    local scale = math.max(0.8, math.min(1.8, height / 720))
    local panel_width = width * 0.8
    local panel_height = math.min(height * 0.55, 520 * scale)
    local panel_x = (width - panel_width) / 2
    local osc_bottom = gui_osc_bottom_margin(height)
    local panel_bottom = height - osc_bottom - 20 * scale
    local panel_y = panel_bottom - panel_height
    local padding = 18 * scale
    local header_height = 46 * scale
    local composer_line_height = 25 * scale
    local composer_width = panel_width - padding * 2 - 24 * scale
    local composer_chars = math.max(12, math.floor(composer_width / (12.5 * scale)))
    local composer_lines, composer_cursor_line, composer_cursor_column =
        gui_composer_layout(gui.draft, gui.cursor, composer_chars)
    local visible_composer_lines = math.min(4, #composer_lines)
    local maximum_composer_first = math.max(1, #composer_lines - visible_composer_lines + 1)
    gui.composer_first_line = math.max(1, math.min(gui.composer_first_line, maximum_composer_first))
    if composer_cursor_line < gui.composer_first_line then
        gui.composer_first_line = composer_cursor_line
    elseif composer_cursor_line >= gui.composer_first_line + visible_composer_lines then
        gui.composer_first_line = composer_cursor_line - visible_composer_lines + 1
    end
    local composer_height = (36 + visible_composer_lines * 25) * scale
    local body_top = panel_y + header_height
    local body_bottom = panel_bottom - composer_height
    local line_height = 25 * scale
    local body_width = panel_width - padding * 2 - 10 * scale
    local maximum_chars = math.max(24, math.floor(body_width / (12.5 * scale)))
    local background_ass = assdraw.ass_new()
    local ass = assdraw.ass_new()

    gui_draw_rect(background_ass, panel_x, panel_y, panel_x + panel_width, panel_bottom, "&H171717&", "18")
    gui_draw_rect(background_ass, panel_x, panel_y, panel_x + panel_width, panel_y + header_height, "&H242424&", "08")
    gui_draw_rect(background_ass, panel_x, body_bottom, panel_x + panel_width, panel_bottom, "&H202020&", "08")

    gui_render_header(ass, panel_x, panel_y, panel_width, header_height, padding, scale)

    gui_render_transcript(ass, panel_x, panel_width, body_top, body_bottom,
        padding, scale, line_height, maximum_chars)

    gui_render_composer(ass, composer_lines, composer_cursor_line, composer_cursor_column,
        gui.composer_first_line, panel_x, panel_width, body_bottom, panel_bottom,
        padding, scale, composer_line_height)

    gui_render_approval(ass, panel_x, panel_width, panel_bottom, body_top, padding, scale)

    if not active_approval and gui.new_activity and gui.scroll > 0 then
        ass:new_event()
        ass:an(2)
        ass:pos(panel_x + panel_width / 2, body_bottom - 4 * scale)
        ass:append("{\\fs" .. tostring(math.floor(15 * scale)) .. "\\bord1\\shad0\\1c&H77C8FF&}New activity")
    end

    if not active_approval then
        local shortcuts = "Enter Send · Shift+Enter New line · Ctrl+V Paste"
        if request_state.stopping then
            shortcuts = "Stopping… · Shift+Enter New line · Ctrl+V Paste"
        elseif request_state.id then
            shortcuts = "Shift+Enter New line · Ctrl+V Paste"
        end
        ass:new_event()
        ass:an(1)
        ass:pos(panel_x + padding, panel_bottom - 8 * scale)
        ass:append("{\\fs" .. tostring(math.floor(17 * scale)) .. "\\bord0\\shad0\\1c&HAAAAAA&}"
            .. shortcuts)
    end

    gui.background_overlay.res_x = width
    gui.background_overlay.res_y = height
    gui.background_overlay.z = -100
    gui.background_overlay.data = background_ass.text
    gui.background_overlay:update()

    gui.overlay.res_x = width
    gui.overlay.res_y = height
    gui.overlay.z = 1900
    gui.overlay.data = ass.text
    gui.overlay:update()
end

local function gui_append(kind, text, values)
    values = values or {}
    local entry = {
        id = gui.next_entry_id,
        kind = kind,
        text = bounded_text(text, 4000),
        request_id = values.request_id,
        transient = values.transient and true or false,
    }
    gui.next_entry_id = gui.next_entry_id + 1
    gui.entries[#gui.entries + 1] = entry
    if gui.scroll > 0 then
        gui.preserve_scroll = true
        gui.new_activity = true
    end
    gui_trim_entries()
    gui_render()
    return entry.id
end

local function gui_set_progress(message, request_id)
    local text = bounded_text(message or "Working…", 500)
    if gui.progress_id then
        local entry = gui_find_entry(gui.progress_id)
        if entry then
            if gui.scroll > 0 then
                gui.preserve_scroll = true
            end
            entry.text = text
            entry.request_id = request_id
            gui_render()
            return
        end
    end
    gui.progress_id = gui_append("progress", text, { request_id = request_id, transient = true })
end

local function gui_request_finished(kind, message, request_id)
    gui_remove_progress()
    if trim(message) ~= "" then
        gui_append(kind, message, { request_id = request_id or request_state.id })
    else
        gui_render()
    end
end

local function gui_set_notice(message)
    gui.notice = bounded_text(message, 80)
    if gui.notice_timer then
        gui.notice_timer:kill()
    end
    gui.notice_timer = mp.add_timeout(2, function()
        gui.notice = nil
        gui.notice_timer = nil
        gui_render()
    end)
    gui_render()
end

local function gui_copy_text(text)
    local backend = mp.get_property("current-clipboard-backend", "")
    local ok = pcall(mp.set_property, "clipboard/text", tostring(text or ""))
    if not ok or backend == "" then
        gui_append("error", "Clipboard is unavailable in this mpv build.")
        return false
    end
    gui_set_notice("Copied")
    return true
end

local function gui_copy_selected()
    if gui.selected_id then
        local entry = gui_find_entry(gui.selected_id)
        if entry then
            gui_copy_text(entry.text)
            return
        end
    end
    gui_copy_text(gui.draft)
end

local function gui_copy_transcript()
    local parts = {}
    for _, entry in ipairs(gui.entries) do
        if not entry.transient then
            parts[#parts + 1] = gui_entry_label(entry.kind) .. ": " .. entry.text
        end
    end
    gui_copy_text(table.concat(parts, "\n\n"))
end

local function gui_scroll(amount)
    gui.preserve_scroll = false
    gui.scroll = math.max(0, math.min(gui.max_scroll, gui.scroll + amount * gui.scroll_step))
    if gui.scroll == 0 then
        gui.new_activity = false
    end
    gui_render()
end

local function gui_remove_bindings()
    for _, name in ipairs(gui.bindings) do
        mp.remove_key_binding(name)
    end
    gui.bindings = {}
    gui.selection_bindings = {}
    gui.busy_bindings = {}
    gui.approval_bindings = {}
end

local function gui_add_binding(key, name, callback, flags)
    if not shortcut_enabled(key) then
        return
    end
    local full_name = "mpv-agent-gui/" .. name
    gui.bindings[#gui.bindings + 1] = full_name
    mp.add_forced_key_binding(key, full_name, callback, flags)
end

local function gui_remove_selection_bindings()
    for _, name in ipairs(gui.selection_bindings) do
        mp.remove_key_binding(name)
        for index = #gui.bindings, 1, -1 do
            if gui.bindings[index] == name then
                table.remove(gui.bindings, index)
            end
        end
    end
    gui.selection_bindings = {}
end

local function gui_set_selected(entry_id)
    gui.selected_id = entry_id
    gui_remove_selection_bindings()
    if entry_id then
        local home_name = "mpv-agent-gui/transcript-home"
        local end_name = "mpv-agent-gui/transcript-end"
        gui.selection_bindings = { home_name, end_name }
        gui.bindings[#gui.bindings + 1] = home_name
        gui.bindings[#gui.bindings + 1] = end_name
        mp.add_forced_key_binding("HOME", home_name, function()
            gui.preserve_scroll = false
            gui.scroll = gui.max_scroll
            gui.selected_id = gui.entries[1] and gui.entries[1].id or nil
            gui_render()
        end)
        mp.add_forced_key_binding("END", end_name, function()
            gui.preserve_scroll = false
            gui.scroll = 0
            gui.new_activity = false
            gui.selected_id = gui.entries[#gui.entries] and gui.entries[#gui.entries].id or nil
            gui_render()
        end)
    end
    gui_render()
end

local function gui_focus_composer()
    if gui.selected_id then
        gui.selected_id = nil
        gui_remove_selection_bindings()
    end
end

local function gui_edit_finished()
    gui.history_position = #gui.history + 1
    gui_focus_composer()
    gui_render()
end

local function gui_insert_text(value)
    local text = tostring(value or ""):gsub("\r\n", "\n"):gsub("\r", "\n")
    if text == "" then
        return
    end
    gui.draft = gui.draft:sub(1, gui.cursor - 1) .. text .. gui.draft:sub(gui.cursor)
    gui.cursor = gui.cursor + #text
    gui_edit_finished()
end

local function gui_backspace()
    if gui.cursor <= 1 then
        return
    end
    local previous = previous_utf8(gui.draft, gui.cursor)
    gui.draft = gui.draft:sub(1, previous - 1) .. gui.draft:sub(gui.cursor)
    gui.cursor = previous
    gui_edit_finished()
end

local function gui_delete()
    if gui.cursor > #gui.draft then
        return
    end
    gui.draft = gui.draft:sub(1, gui.cursor - 1)
        .. gui.draft:sub(next_utf8(gui.draft, gui.cursor))
    gui_edit_finished()
end

local function gui_move_cursor(direction)
    if direction < 0 then
        gui.cursor = previous_utf8(gui.draft, gui.cursor)
    else
        gui.cursor = next_utf8(gui.draft, gui.cursor)
    end
    gui_focus_composer()
    gui_render()
end

local function gui_move_word(direction)
    local chars = utf8_chars(gui.draft)
    local index = utf8_cursor_index(gui.draft, gui.cursor)
    if direction < 0 then
        while index > 0 and chars[index]:match("%s") do
            index = index - 1
        end
        while index > 0 and not chars[index]:match("%s") do
            index = index - 1
        end
    else
        while index < #chars and not chars[index + 1]:match("%s") do
            index = index + 1
        end
        while index < #chars and chars[index + 1]:match("%s") do
            index = index + 1
        end
    end
    gui.cursor = utf8_byte_position(gui.draft, index)
    gui_focus_composer()
    gui_render()
end

local function gui_delete_word(direction)
    local original = gui.cursor
    gui_move_word(direction)
    local target = gui.cursor
    if direction < 0 then
        gui.draft = gui.draft:sub(1, target - 1) .. gui.draft:sub(original)
        gui.cursor = target
    else
        gui.draft = gui.draft:sub(1, original - 1) .. gui.draft:sub(target)
        gui.cursor = original
    end
    gui_edit_finished()
end

local function gui_move_history(direction)
    local final_position = #gui.history + 1
    if gui.history_position == final_position then
        gui.history_draft = gui.draft
    end
    local position = math.max(1, math.min(final_position, gui.history_position + direction))
    if #gui.history == 0 or position == gui.history_position then
        return
    end
    gui.history_position = position
    gui.draft = position == final_position and gui.history_draft or gui.history[position]
    gui.cursor = #gui.draft + 1
    gui.composer_first_line = 1
    gui_focus_composer()
    gui_render()
end

local function gui_add_history(text)
    for index = #gui.history, 1, -1 do
        if gui.history[index] == text then
            table.remove(gui.history, index)
            break
        end
    end
    gui.history[#gui.history + 1] = text
    gui.history_position = #gui.history + 1
    gui.history_draft = ""
end

local function gui_paste()
    pcall(mp.commandv, "update-clipboard", "text")
    local ok, text = pcall(mp.get_property, "clipboard/text", "")
    if not ok then
        gui_set_notice("Clipboard unavailable")
        return
    end
    gui_insert_text(text)
end

local function gui_submit_draft()
    if request_state.id then
        gui_set_notice("Request already running")
        return
    end
    if trim(gui.draft) == "" then
        gui_set_notice("Enter a request")
        return
    end
    local text = gui.draft
    gui_add_history(text)
    gui.draft = ""
    gui.cursor = 1
    gui.composer_first_line = 1
    gui_render()
    submit_prompt(text)
end

local function gui_close()
    if not gui.open then
        return
    end
    gui.open = false
    gui_remove_bindings()
    pcall(mp.set_property_native, "input-ime", gui.ime_was_enabled)
    pcall(mp.set_property_native, "user-data/mpv/console/open", false)
    pcall(mp.set_property_native, "user-data/mpv-agent/gui-open", false)
    gui_render()
end

local function gui_on_click()
    local x, y = mp.get_mouse_pos()
    if not x or not y then
        return
    end
    for index = #gui.hitboxes, 1, -1 do
        local box = gui.hitboxes[index]
        if x >= box.x1 and x <= box.x2 and y >= box.y1 and y <= box.y2 then
            if box.kind == "close" then
                gui_close()
            elseif box.kind == "stop" then
                cancel_active_request()
            elseif box.kind == "copy" then
                gui_copy_selected()
            elseif box.kind == "approve" then
                resolve_active_approval(true)
            elseif box.kind == "deny" then
                resolve_active_approval(false)
            elseif box.kind == "scrollbar" then
                local page_lines = math.max(1, math.floor(gui.viewport_height / gui.scroll_step) - 1)
                if y < box.thumb_y1 then
                    gui_scroll(page_lines)
                elseif y > box.thumb_y2 then
                    gui_scroll(-page_lines)
                end
            elseif box.kind == "entry" then
                gui_set_selected(box.entry_id)
            elseif box.kind == "composer" then
                gui_set_selected(nil)
            end
            return
        end
    end
    gui_set_selected(nil)
end

local function gui_remove_busy_bindings()
    for _, name in ipairs(gui.busy_bindings) do
        mp.remove_key_binding(name)
        for index = #gui.bindings, 1, -1 do
            if gui.bindings[index] == name then
                table.remove(gui.bindings, index)
            end
        end
    end
    gui.busy_bindings = {}
end

local function gui_remove_approval_bindings()
    for _, name in ipairs(gui.approval_bindings) do
        mp.remove_key_binding(name)
        for index = #gui.bindings, 1, -1 do
            if gui.bindings[index] == name then
                table.remove(gui.bindings, index)
            end
        end
    end
    gui.approval_bindings = {}
end

local function gui_install_approval_bindings()
    gui_remove_approval_bindings()
    if not gui.open or not active_approval then
        return
    end
    local function add(key, name, callback)
        if not shortcut_enabled(key) then
            return
        end
        local full_name = "mpv-agent-gui/approval-" .. name
        gui.approval_bindings[#gui.approval_bindings + 1] = full_name
        gui.bindings[#gui.bindings + 1] = full_name
        mp.add_forced_key_binding(key, full_name, callback)
    end
    local function select(choice)
        if active_approval then
            active_approval.choice = choice
            gui_render()
        end
    end
    local function toggle()
        if active_approval then
            select(active_approval.choice == "approve" and "deny" or "approve")
        end
    end
    add("TAB", "tab", toggle)
    add("Shift+TAB", "shift-tab", toggle)
    add("LEFT", "left", function() select("approve") end)
    add("RIGHT", "right", function() select("deny") end)
    add("ENTER", "enter", function()
        if active_approval then resolve_active_approval(active_approval.choice == "approve") end
    end)
    add("KP_ENTER", "kp-enter", function()
        if active_approval then resolve_active_approval(active_approval.choice == "approve") end
    end)
end

local function gui_install_busy_bindings()
    gui_remove_busy_bindings()
    if not gui.open or not request_state.id then
        return
    end
    for _, item in ipairs({ { "ENTER", "busy-enter" }, { "KP_ENTER", "busy-kp-enter" } }) do
        local name = "mpv-agent-gui/" .. item[2]
        gui.busy_bindings[#gui.busy_bindings + 1] = name
        gui.bindings[#gui.bindings + 1] = name
        mp.add_forced_key_binding(item[1], name, function()
            gui_set_notice("Request already running")
        end)
    end
    local stop_name = "mpv-agent-gui/busy-stop"
    if shortcut_enabled(opts.key_stop) then
        gui.busy_bindings[#gui.busy_bindings + 1] = stop_name
        gui.bindings[#gui.bindings + 1] = stop_name
        mp.add_forced_key_binding(opts.key_stop, stop_name, cancel_active_request)
    end
end

local function gui_install_input_bindings()
    local repeatable = { repeatable = true }
    local bindings = {
        { "ENTER", "input-enter", gui_submit_draft },
        { "KP_ENTER", "input-kp-enter", gui_submit_draft },
        { "Shift+ENTER", "input-newline", function() gui_insert_text("\n") end },
        { "BS", "input-backspace", gui_backspace },
        { "Shift+BS", "input-shift-backspace", gui_backspace },
        { "DEL", "input-delete", gui_delete },
        { "Shift+DEL", "input-shift-delete", gui_delete },
        { "LEFT", "input-left", function() gui_move_cursor(-1) end },
        { "RIGHT", "input-right", function() gui_move_cursor(1) end },
        { "Ctrl+LEFT", "input-word-left", function() gui_move_word(-1) end },
        { "Ctrl+RIGHT", "input-word-right", function() gui_move_word(1) end },
        { "Ctrl+BS", "input-delete-word-left", function() gui_delete_word(-1) end },
        { "Ctrl+DEL", "input-delete-word-right", function() gui_delete_word(1) end },
        { "HOME", "input-home", function()
            gui.cursor = 1
            gui_focus_composer()
            gui_render()
        end },
        { "END", "input-end", function()
            gui.cursor = #gui.draft + 1
            gui_focus_composer()
            gui_render()
        end },
        { "Ctrl+e", "input-ctrl-end", function()
            gui.cursor = #gui.draft + 1
            gui_focus_composer()
            gui_render()
        end },
        { "UP", "input-history-up", function() gui_move_history(-1) end },
        { "DOWN", "input-history-down", function() gui_move_history(1) end },
        { "Ctrl+v", "input-paste", gui_paste },
        { "Meta+v", "input-meta-paste", gui_paste },
        { "Shift+INS", "input-primary-paste", gui_paste },
        { "Ctrl+k", "input-delete-to-end", function()
            gui.draft = gui.draft:sub(1, gui.cursor - 1)
            gui_edit_finished()
        end },
        { "Ctrl+u", "input-delete-to-start", function()
            gui.draft = gui.draft:sub(gui.cursor)
            gui.cursor = 1
            gui_edit_finished()
        end },
        { "KP_DEC", "input-kp-decimal", function() gui_insert_text(".") end },
        { "KP_ADD", "input-kp-add", function() gui_insert_text("+") end },
        { "KP_SUBTRACT", "input-kp-subtract", function() gui_insert_text("-") end },
        { "KP_MULTIPLY", "input-kp-multiply", function() gui_insert_text("*") end },
        { "KP_DIVIDE", "input-kp-divide", function() gui_insert_text("/") end },
    }
    for _, binding in ipairs(bindings) do
        gui_add_binding(binding[1], binding[2], binding[3], repeatable)
    end
    for digit = 0, 9 do
        local value = tostring(digit)
        gui_add_binding("KP" .. value, "input-kp-" .. value, function()
            gui_insert_text(value)
        end, repeatable)
    end
    gui_add_binding("any_unicode", "input-text", function(info)
        if info.key_text and (info.event == "press" or info.event == "down" or info.event == "repeat") then
            gui_insert_text(info.key_text)
        end
    end, { repeatable = true, complex = true })
end

local function gui_install_bindings()
    gui_remove_bindings()
    gui_install_input_bindings()
    gui_add_binding(opts.key_copy, "copy", gui_copy_selected)
    gui_add_binding(opts.key_copy_transcript, "copy-transcript", gui_copy_transcript)
    gui_add_binding("WHEEL_UP", "scroll-up", function() gui_scroll(1) end, { repeatable = true })
    gui_add_binding("WHEEL_DOWN", "scroll-down", function() gui_scroll(-1) end, { repeatable = true })
    gui_add_binding("PGUP", "page-up", function() gui_scroll(5) end, { repeatable = true })
    gui_add_binding("PGDWN", "page-down", function() gui_scroll(-5) end, { repeatable = true })
    gui_add_binding("MBTN_LEFT", "click", gui_on_click)
    gui_add_binding(opts.key_toggle, "hide", gui_close)
    gui_add_binding("ESC", "ignore-escape", function()
        if shortcut_enabled(opts.key_toggle) then
            gui_set_notice(shortcut_label(opts.key_toggle) .. " hides mpv-agent")
        else
            gui_set_notice("Use Close to hide mpv-agent")
        end
    end)
    gui_add_binding(opts.key_approve, "approve", function()
        if active_approval then resolve_active_approval(true) end
    end)
    gui_add_binding(opts.key_deny, "deny", function()
        if active_approval then resolve_active_approval(false) end
    end)
    gui_install_busy_bindings()
    gui_install_approval_bindings()
end

local function gui_prerequisites_available()
    local version = mp.get_property("mpv-version", "")
    local major, minor = version:match("(%d+)%.(%d+)")
    if major and minor and (tonumber(major) < 1 and tonumber(minor) < 41) then
        msg.error("mpv-agent GUI requires mpv 0.41 or newer; found " .. version)
        return false
    end
    local ok, video_osd = pcall(mp.get_property_native, "video-osd")
    if ok and video_osd == false then
        msg.error("mpv-agent GUI requires an active video OSD")
        return false
    end
    return true
end

local function gui_open()
    if not gui_prerequisites_available() then
        return false
    end
    if gui.open then
        gui_render()
        return true
    end
    gui.open = true
    gui.history_position = #gui.history + 1
    gui.ime_was_enabled = mp.get_property_native("input-ime", false) and true or false
    pcall(mp.set_property_native, "input-ime", true)
    pcall(mp.set_property_native, "user-data/mpv/console/open", true)
    gui_install_bindings()
    gui_render()
    mp.add_timeout(0, function()
        if gui.open then
            pcall(mp.set_property_native, "user-data/mpv-agent/gui-open", true)
        end
    end)
    return true
end

local function explicit_osd(message)
    local text = bounded_text(message, 240)
    mp.osd_message(text, 4)
end

local function get_native(name)
    local ok, value = pcall(mp.get_property_native, name)
    if ok then
        return value
    end
    return nil
end

local function find_track(track_list, track_id, expected_type)
    if track_id == nil or track_id == "no" or track_id == "auto" then
        return nil
    end
    local numeric_id = tonumber(track_id)
    if not numeric_id then
        return nil
    end
    for _, track in ipairs(track_list or {}) do
        if tonumber(track.id) == numeric_id and track.type == expected_type then
            return track
        end
    end
    return nil
end

local function current_track(track_list, property, expected_type)
    return find_track(track_list, get_native(property), expected_type)
end

local function config_snapshot()
    return {
        enabled = opts.enabled,
        backend = opts.backend,
        agent_access = opts.agent_access,
        mpv_access = opts.mpv_access,
        custom_command = opts.custom_command,
        timeout_sec = opts.timeout_sec,
        openai_model = opts.openai_model,
        openai_base_url = opts.openai_base_url,
        openai_api_key_env = opts.openai_api_key_env,
        max_actions = opts.max_actions,
        key_toggle = opts.key_toggle,
        key_stop = opts.key_stop,
        key_copy = opts.key_copy,
        key_copy_transcript = opts.key_copy_transcript,
        key_approve = opts.key_approve,
        key_deny = opts.key_deny,
    }
end

local function stop_request_status()
    if request_state.timer then
        request_state.timer:kill()
        request_state.timer = nil
    end
    request_state.started_at = nil
    gui_render()
end

local function start_request_status(request_id)
    stop_request_status()
    request_state.started_at = mp.get_time()
    local last_logged = 0
    request_state.timer = mp.add_periodic_timer(1, function()
        if request_state.id ~= request_id or not request_state.started_at then
            stop_request_status()
            return
        end
        local elapsed = math.floor(mp.get_time() - request_state.started_at)
        if elapsed >= last_logged + 5 then
            last_logged = elapsed
            msg.info("request " .. tostring(request_id) .. " still running after " .. tostring(elapsed) .. "s")
        end
        gui_render()
    end)
end

local function config_paths_snapshot()
    local result = {}
    local candidates = {
        "mpv.conf",
        "input.conf",
        "script-opts",
        "scripts",
    }
    for _, name in ipairs(candidates) do
        local ok, path = pcall(mp.find_config_file, name)
        if ok and type(path) == "string" and path ~= "" then
            result[#result + 1] = {
                name = name,
                path = path,
            }
        end
    end
    return result
end

local function context_snapshot()
    local track_list = get_native("track-list") or {}

    return {
        path = get_native("path"),
        filename = get_native("filename"),
        duration = get_native("duration"),
        time_pos = get_native("time-pos"),
        pause = get_native("pause"),
        playlist_pos = get_native("playlist-pos"),
        playlist_count = get_native("playlist-count"),
        track_list = track_list,
        current_tracks = {
            audio = current_track(track_list, "aid", "audio"),
            sub = current_track(track_list, "sid", "sub"),
            sub2 = current_track(track_list, "secondary-sid", "sub"),
        },
        properties = {
            aid = get_native("aid"),
            sid = get_native("sid"),
            secondary_sid = get_native("secondary-sid"),
            speed = get_native("speed"),
            sub_delay = get_native("sub-delay"),
            secondary_sub_delay = get_native("secondary-sub-delay"),
            volume = get_native("volume"),
            mute = get_native("mute"),
        },
        config_paths = config_paths_snapshot(),
    }
end

local function next_request_id()
    request_counter = request_counter + 1
    return tostring(os.time()) .. "-" .. tostring(request_counter)
end

local function contains_action(action_type)
    for _, allowed in ipairs(allowed_actions) do
        if allowed == action_type then
            return true
        end
    end
    return false
end

local function configured_max_actions()
    local value = tonumber(opts.max_actions)
    if not value or value < 1 then
        return 5
    end
    return math.floor(value)
end

local function validate_track_value(value, spec, track_list)
    if value == "no" or value == "auto" then
        return true
    end
    if type(value) ~= "number" then
        return false, "track value must be a number, 'auto', or 'no'"
    end
    if not find_track(track_list, value, spec.track_type) then
        return false, "track id does not exist for expected type"
    end
    return true
end

local is_guarded_property
local validate_generic_property

local function validate_property_value(property, value, track_list)
    if type(property) ~= "string" or property == "" or #property > 240 then
        return false, "property must be a bounded non-empty string"
    end
    if opts.mpv_access == "guarded" and is_guarded_property(property) then
        return false, "property is blocked by mpv_access=guarded"
    end
    if opts.mpv_access ~= "guarded" then
        return validate_generic_property(property, value)
    end
    local spec = property_specs[property]
    if not spec then
        return validate_generic_property(property, value)
    end

    if spec.kind == "track" then
        return validate_track_value(value, spec, track_list)
    end

    if spec.kind == "boolean" then
        if type(value) == "boolean" then
            return true
        end
        return false, "property value must be boolean"
    end

    if spec.kind == "number" then
        if type(value) ~= "number" then
            return false, "property value must be numeric"
        end
        if spec.min and value < spec.min then
            return false, "property value is below minimum"
        end
        if spec.max and value > spec.max then
            return false, "property value is above maximum"
        end
        return true
    end

    return false, "unsupported property validator"
end

local function finite_number(value)
    return type(value) == "number" and value == value and value ~= math.huge and value ~= -math.huge
end

local function mpv_named_items(property)
    local ok, values = pcall(mp.get_property_native, property)
    local names = {}
    if ok and type(values) == "table" then
        for _, value in ipairs(values) do
            if type(value) == "string" then
                names[value] = true
            elseif type(value) == "table" and type(value.name) == "string" then
                names[value.name] = true
            end
        end
    end
    return names
end

local function mpv_has_property(name)
    return mpv_named_items("property-list")[name] and true or false
end

local function mpv_has_command(name)
    return mpv_named_items("command-list")[name] and true or false
end

is_guarded_property = function(name)
    if guarded_properties[name] then
        return true
    end
    return string.match(name, "^ytdl") ~= nil
        or string.match(name, "^http%-header") ~= nil
        or string.match(name, "^tls%-") ~= nil
end

validate_generic_property = function(property, value)
    if not mpv_has_property(property) then
        return false, "property is not available in this mpv build"
    end
    if type(value) == "number" then
        return finite_number(value), "property value must be finite"
    end
    if type(value) == "boolean" then
        return true
    end
    if type(value) == "string" and #value <= 4096 and not string.find(value, "\0", 1, true) then
        return true
    end
    return false, "property value must be a bounded string, finite number, or boolean"
end

local function validate_generic_command(command)
    if #command > 32 then
        return false, "command accepts at most 31 arguments"
    end
    if not mpv_has_command(command[1]) then
        return false, "command is not available in this mpv build"
    end
    for index, value in ipairs(command) do
        local kind = type(value)
        if kind == "number" and not finite_number(value) then
            return false, "command argument " .. tostring(index) .. " must be finite"
        end
        if kind ~= "string" and kind ~= "number" and kind ~= "boolean" then
            return false, "command arguments must be strings, finite numbers, or booleans"
        end
        if kind == "string" and (#value > 4096 or string.find(value, "\0", 1, true)) then
            return false, "command string arguments must be bounded and contain no NUL"
        end
    end
    return true
end

local function validate_command(command, context)
    if type(command) ~= "table" or type(command[1]) ~= "string" then
        return false, "command must be an array beginning with a command name"
    end

    local name = command[1]
    local generic_ok, generic_err = validate_generic_command(command)
    if not generic_ok then
        return false, generic_err
    end
    if opts.mpv_access == "guarded" and guarded_commands[name] then
        return false, "command is blocked by mpv_access=guarded"
    end
    if opts.mpv_access == "guarded"
        and (name == "set" or name == "add" or name == "multiply" or name == "cycle"
            or name == "cycle-values" or name == "change-list")
        and type(command[2]) == "string" and is_guarded_property(command[2]) then
        return false, "command targets a property blocked by mpv_access=guarded"
    end
    if opts.mpv_access ~= "guarded" then
        return true
    end
    if not command_specs[name] then
        return true
    end

    if name == "seek" then
        if #command < 2 or #command > 3 then
            return false, "seek accepts an offset and optional mode"
        end
        if not finite_number(command[2]) then
            return false, "seek offset must be numeric"
        end
        local mode = command[3] or "relative"
        if mode ~= "relative" and mode ~= "absolute" and mode ~= "absolute-percent" then
            return false, "seek mode is not allowed"
        end
        if mode == "relative" and (command[2] < -86400 or command[2] > 86400) then
            return false, "relative seek offset must be between -86400 and 86400 seconds"
        end
        if mode == "absolute-percent" and (command[2] < 0 or command[2] > 100) then
            return false, "absolute-percent seek target must be between 0 and 100"
        end
        if mode == "absolute" then
            if command[2] < 0 then
                return false, "absolute seek target must not be negative"
            end
            local duration = context and context.duration
            if finite_number(duration) and duration >= 0 and command[2] > duration then
                return false, "absolute seek target exceeds media duration"
            end
        end
    elseif name == "cycle" then
        if #command < 2 or #command > 3 then
            return false, "cycle accepts a property and optional direction"
        end
        if type(command[2]) ~= "string" or not mpv_has_property(command[2]) then
            return false, "cycle property is not available in this mpv build"
        end
        if command[3] ~= nil and command[3] ~= "up" and command[3] ~= "down" then
            return false, "cycle direction must be 'up' or 'down'"
        end
    elseif name == "playlist-next" or name == "playlist-prev" then
        if #command ~= 1 then
            return false, "playlist command does not accept arguments"
        end
    elseif name == "sub-add" then
        if #command < 2 or #command > 5 then
            return false, "sub-add accepts a path and optional flags, title, and language"
        end
        local path = command[2]
        if type(path) ~= "string" or path == "" or #path > 4096 or string.find(path, "\0", 1, true) then
            return false, "sub-add path must be a bounded non-empty string"
        end
        local info = utils.file_info(path)
        if not info or not info.is_file then
            return false, "sub-add path must name an existing local file"
        end
        if command[3] ~= nil and command[3] ~= "select" and command[3] ~= "auto" and command[3] ~= "cached" then
            return false, "sub-add flags must be 'select', 'auto', or 'cached'"
        end
        if command[4] ~= nil and (type(command[4]) ~= "string" or #command[4] > 240) then
            return false, "sub-add title must be a string of at most 240 characters"
        end
        if command[5] ~= nil and (type(command[5]) ~= "string" or #command[5] > 64) then
            return false, "sub-add language must be a string of at most 64 characters"
        end
    end

    return true
end

local function validate_action(action, context)
    if type(action) ~= "table" then
        return false, "action must be an object"
    end

    if not contains_action(action.type) then
        return false, "action type is not allowed"
    end

    if action.type == "set_property" then
        if type(action.property) ~= "string" then
            return false, "set_property.property must be a string"
        end
        return validate_property_value(action.property, action.value, context.track_list)
    end

    if action.type == "command" then
        return validate_command(action.command, context)
    end

    if action.type == "show_osd" then
        if type(action.message) ~= "string" then
            return false, "show_osd.message must be a string"
        end
        return true
    end

    return false, "unsupported action"
end

local function validate_plan(plan, context, expected_request_id)
    if type(plan) ~= "table" then
        return false, "helper response must be an object"
    end
    if plan.type ~= "action_plan" then
        return false, "helper response type must be action_plan"
    end
    if plan.error ~= nil and type(plan.error) ~= "boolean" then
        return false, "action_plan.error must be boolean when present"
    end
    if plan.cancelled ~= nil and type(plan.cancelled) ~= "boolean" then
        return false, "action_plan.cancelled must be boolean when present"
    end
    if plan.conversation_restarted ~= nil and type(plan.conversation_restarted) ~= "boolean" then
        return false, "action_plan.conversation_restarted must be boolean when present"
    end
    if plan.cancelled then
        if plan.cancel_reason ~= "user" and plan.cancel_reason ~= "timeout" then
            return false, "cancelled action_plan.cancel_reason must be user or timeout"
        end
    elseif plan.cancel_reason ~= nil then
        return false, "action_plan.cancel_reason requires cancelled=true"
    end
    if plan.request_id ~= expected_request_id then
        return false, "helper response request_id does not match the active request"
    end
    if type(plan.actions) ~= "table" then
        return false, "action_plan.actions must be an array"
    end
    if plan.cancelled and #plan.actions > 0 then
        return false, "cancelled action_plan must not contain actions"
    end

    local max_actions = configured_max_actions()
    if #plan.actions > max_actions then
        return false, "action count exceeds max_actions"
    end

    for index, action in ipairs(plan.actions) do
        local ok, err = validate_action(action, context)
        if not ok then
            return false, "action " .. tostring(index) .. ": " .. err
        end
    end

    return true
end

local function command_argument(value)
    if type(value) == "boolean" then
        return value and "yes" or "no"
    end
    return tostring(value)
end

local function execute_action(action)
    if action.type == "set_property" then
        mp.commandv("osd-auto", "set", action.property, command_argument(action.value))
        return
    end

    if action.type == "command" then
        local command = { "osd-auto" }
        for _, argument in ipairs(action.command) do
            command[#command + 1] = command_argument(argument)
        end
        mp.commandv(unpack_args(command))
        return
    end

    if action.type == "show_osd" then
        explicit_osd(action.message)
        return
    end
end

local function action_label(action)
    if action.type == "set_property" then
        return "set " .. tostring(action.property or "?") .. " = "
            .. bounded_text(utils.format_json(action.value), 160)
    end
    if action.type == "command" then
        return "command " .. bounded_text(utils.format_json(action.command), 180)
    end
    if action.type == "show_osd" then
        return "show_osd " .. bounded_text(action.message, 160)
    end
    return tostring(action.type or "mpv action")
end

local function run_mutation(action, values, done)
    values = values or {}
    local request_id = tostring(values.request_id or "")
    if values.context then
        local valid, validation_err = validate_action(action, values.context)
        if not valid then
            done(false, nil, validation_err)
            return
        end
    end

    local function execute_validated()
        local tool_state
        if values.count_action then
            tool_state = active_tool_requests[request_id]
            if not tool_state then
                done(false, nil, "request is no longer active")
                return
            end
            if tool_state.action_count >= tool_state.max_actions then
                done(false, nil, "action count exceeds max_actions")
                return
            end
            tool_state.action_count = tool_state.action_count + 1
        end
        local executed, execute_err = pcall(execute_action, action)
        if not executed then
            done(false, nil, execute_err)
            return
        end
        done(true, { executed = true, validation = "passed" })
    end

    if opts.mpv_access == "ask" then
        show_approval({
            request_id = request_id,
            provider = "mpv",
            kind = "control",
            title = "Allow this mpv action?",
            summary = values.label or action_label(action),
            details = bounded_text(utils.format_json(action), 2000),
            resolve = function(approved, reason)
                if approved then execute_validated()
                else done(false, nil, reason or "mpv action denied by user") end
            end,
        })
        return
    end
    execute_validated()
end

local function execute_plan(plan, request_id, done)
    local index = 1
    local function execute_next()
        local action = plan.actions[index]
        if not action then
            done(true)
            return
        end
        run_mutation(action, { request_id = request_id }, function(executed, _, execution_err)
            if not executed then
                done(false, execution_err)
                return
            end
            index = index + 1
            execute_next()
        end)
    end
    execute_next()
end

local helper_routing

local function load_helper_routing()
    if helper_routing ~= nil then
        return helper_routing
    end
    helper_routing = false
    local manifest_path = mp.find_config_file("script-opts/mpv-agent.install.json")
    if not manifest_path then
        return false
    end
    local file = io.open(manifest_path, "r")
    if not file then
        return false
    end
    local manifest = utils.parse_json(file:read("*a"))
    file:close()
    if type(manifest) ~= "table"
        or type(manifest.node_path) ~= "string" or manifest.node_path == ""
        or type(manifest.cli_path) ~= "string" or manifest.cli_path == "" then
        return false
    end
    helper_routing = { manifest.node_path, manifest.cli_path }
    return helper_routing
end

local function helper_base_argv()
    local routing = load_helper_routing()
    if not routing then
        return {}
    end
    return { routing[1], routing[2] }
end

local function helper_health_argv(timeout_ms)
    local args = helper_base_argv()
    args[#args + 1] = "--health"
    args[#args + 1] = "--session-file"
    args[#args + 1] = session_file
    args[#args + 1] = "--timeout-ms"
    args[#args + 1] = tostring(timeout_ms)
    return args
end

local function helper_is_healthy(timeout_ms)
    local ok, result = pcall(mp.command_native, {
        name = "subprocess",
        playback_only = false,
        capture_stdout = true,
        capture_stderr = true,
        args = helper_health_argv(timeout_ms),
    })
    return ok and result and result.status == 0
end

local function start_helper_server()
    if #helper_base_argv() == 0 then
        msg.error("install manifest is missing helper routing; run the local mpv-agent install script")
        return false
    end
    local restarted = false
    if helper_server_started then
        if helper_is_healthy(1000) then
            return true
        end
        msg.warn("helper server is not healthy; restarting it")
        restarted = true
        helper_server_started = false
        os.remove(session_file)
    end

    os.remove(session_file)
    local args = helper_base_argv()
    args[#args + 1] = "--serve"
    args[#args + 1] = "--session-file"
    args[#args + 1] = session_file

    msg.debug("starting helper server: " .. table.concat(args, " "))
    local ok, result = pcall(mp.command_native, {
        name = "subprocess",
        playback_only = false,
        detach = true,
        args = args,
    })

    if not ok or (result and result.status and result.status ~= 0) then
        local status = result and result.status or "unknown"
        msg.error("failed to start helper server: " .. tostring(status))
        return false
    end

    helper_server_started = true
    if not helper_is_healthy(5000) then
        helper_server_started = false
        os.remove(session_file)
        msg.error("helper server did not become healthy")
        return false
    end
    if restarted then
        gui_append("system", "Agent runtime restarted — previous provider conversation is no longer active.")
    end
    return true
end

local function helper_client_argv(request_file)
    local args = helper_base_argv()
    args[#args + 1] = "--once"
    args[#args + 1] = "--client"
    args[#args + 1] = "--session-file"
    args[#args + 1] = session_file
    args[#args + 1] = "--request-file"
    args[#args + 1] = request_file
    return args
end

local function helper_warmup_argv(request_file)
    local args = helper_base_argv()
    args[#args + 1] = "--warmup"
    args[#args + 1] = "--session-file"
    args[#args + 1] = session_file
    args[#args + 1] = "--request-file"
    args[#args + 1] = request_file
    return args
end

local function helper_tool_next_argv(request_id)
    local args = helper_base_argv()
    args[#args + 1] = "--tool-next"
    args[#args + 1] = "--session-file"
    args[#args + 1] = session_file
    args[#args + 1] = "--request-id"
    args[#args + 1] = request_id
    args[#args + 1] = "--timeout-ms"
    args[#args + 1] = "500"
    return args
end

local function helper_tool_result_argv(result_file)
    local args = helper_base_argv()
    args[#args + 1] = "--tool-result"
    args[#args + 1] = "--session-file"
    args[#args + 1] = session_file
    args[#args + 1] = "--request-file"
    args[#args + 1] = result_file
    return args
end

local function helper_cancel_argv(request_id)
    local args = helper_base_argv()
    args[#args + 1] = "--cancel"
    args[#args + 1] = "--session-file"
    args[#args + 1] = session_file
    args[#args + 1] = "--request-id"
    args[#args + 1] = request_id
    args[#args + 1] = "--timeout-ms"
    args[#args + 1] = "5000"
    return args
end

cancel_active_request = function()
    local request_id = request_state.id
    if not request_id then
        gui_set_notice("No active request")
        return
    end
    if request_state.stopping then
        gui_set_notice("Already stopping")
        return
    end

    request_state.stopping = true
    gui_set_progress("Stopping agent…", request_id)
    msg.info("request " .. tostring(request_id) .. " cancellation requested")

    mp.command_native_async({
        name = "subprocess",
        playback_only = false,
        capture_stdout = true,
        capture_stderr = true,
        args = helper_cancel_argv(request_id),
    }, function(success, result, err)
        if request_state.id ~= request_id then
            return
        end
        if not success or not result or result.status ~= 0 then
            request_state.stopping = false
            gui_set_progress("Cancellation failed; agent is still working.", request_id)
            msg.error("request " .. tostring(request_id) .. " cancellation failed: "
                .. tostring(err or (result and result.stderr) or "unknown"))
            return
        end
        local body, parse_err = utils.parse_json(result.stdout or "")
        if not body then
            request_state.stopping = false
            gui_set_progress("Cancellation response was invalid; agent may still be working.", request_id)
            msg.error("invalid cancellation response: " .. tostring(parse_err))
            return
        end
        if body.active == false then
            gui_set_progress("Agent turn is finishing…", request_id)
        else
            gui_set_progress("Waiting for agent to stop…", request_id)
        end
    end)
end

local function tool_result(request_id, tool_id, ok, result, err)
    local response = {
        request_id = request_id,
        tool_id = tool_id,
        ok = ok and true or false,
    }
    if ok then
        local bounded_result = result or {}
        local encoded = utils.format_json(bounded_result)
        if not encoded or #encoded > max_tool_result_bytes then
            response.ok = false
            response.error = "mpv tool result exceeds 16 KiB"
        else
            response.result = bounded_result
        end
    else
        response.error = string.sub(tostring(err or "mpv tool request failed"), 1, 1000)
    end
    local key = tostring(request_id) .. "|" .. tostring(tool_id)
    local label = active_gui_tools[key]
    if label then
        local line = (response.ok and "✓ " or "✗ ") .. label
        if response.ok and type(response.result) == "table" and response.result.value ~= nil then
            line = line .. " → " .. bounded_text(utils.format_json(response.result.value), 160)
        elseif not response.ok and response.error then
            line = line .. " — " .. bounded_text(response.error, 240)
        end
        gui_append("tool", line, { request_id = request_id })
        active_gui_tools[key] = nil
    end
    return response
end

local function execute_tool_call(call, done)
    local function finish(response)
        done(response)
        return nil
    end
    if type(call) ~= "table" then
        return finish(tool_result("unknown", "unknown", false, nil, "tool call must be an object"))
    end

    local request_id = tostring(call.request_id or "")
    local tool_id = tostring(call.id or "")
    local tool_state = active_tool_requests[request_id]
    if not tool_state then
        return finish(tool_result(request_id, tool_id, false, nil, "request is not active"))
    end
    if request_state.stopping and request_state.id == request_id then
        return finish(tool_result(request_id, tool_id, false, nil, "request is being cancelled"))
    end
    local tool_request = call.tool_request
    if type(tool_request) ~= "table" then
        return finish(tool_result(request_id, tool_id, false, nil, "tool_request must be an object"))
    end
    local tool_type = tostring(tool_request.type or "unknown")
    local tool_label = tool_type
    if tool_type == "get_property" or tool_type == "set_property" then
        tool_label = (tool_type == "set_property" and "set " or "read ") .. tostring(tool_request.property or "?")
        if tool_type == "set_property" then
            tool_label = tool_label .. " = " .. bounded_text(utils.format_json(tool_request.value), 160)
        end
    elseif tool_type == "command" and type(tool_request.command) == "table" then
        tool_label = "command " .. bounded_text(utils.format_json(tool_request.command), 180)
    elseif tool_type == "show_osd" then
        tool_label = "show_osd " .. bounded_text(tool_request.message, 160)
    end
    -- Read-only calls are useful diagnostics, but the visible transcript is
    -- action-oriented. Agents commonly read a property immediately after
    -- setting it, which otherwise makes one effect appear twice.
    if tool_type ~= "get_property" then
        active_gui_tools[request_id .. "|" .. tool_id] = tool_label
    end
    msg.info("request " .. request_id .. " received tool call " .. tool_type)

    if tool_request.type == "get_property" then
        local property = tool_request.property
        if type(property) ~= "string" or property == "" or #property > 240 or not mpv_has_property(property) then
            msg.warn("request " .. request_id .. " rejected unreadable property tool call")
            return finish(tool_result(request_id, tool_id, false, nil, "property is not available in this mpv build"))
        end
        if opts.mpv_access == "guarded" and is_guarded_property(property) then
            msg.warn("request " .. request_id .. " rejected guarded property read")
            return finish(tool_result(request_id, tool_id, false, nil, "property is blocked by mpv_access=guarded"))
        end
        msg.info("request " .. request_id .. " completed get_property for " .. property)
        return finish(tool_result(request_id, tool_id, true, {
            property = property,
            value = get_native(property),
            freshness = "live",
        }))
    end

    local action
    if tool_request.type == "set_property" then
        action = {
            type = "set_property",
            property = tool_request.property,
            value = tool_request.value,
        }
    elseif tool_request.type == "command" then
        action = {
            type = "command",
            command = tool_request.command,
        }
    elseif tool_request.type == "show_osd" then
        action = {
            type = "show_osd",
            message = tool_request.message,
        }
    else
        return finish(tool_result(request_id, tool_id, false, nil, "unsupported mpv tool request"))
    end

    run_mutation(action, {
        request_id = request_id,
        context = context_snapshot(),
        count_action = true,
        label = tool_label,
    }, function(executed, result, execution_err)
        if not executed then
            msg.warn("request " .. request_id .. " rejected " .. tool_type .. ": " .. tostring(execution_err))
            finish(tool_result(request_id, tool_id, false, nil, execution_err))
            return
        end
        msg.info("request " .. request_id .. " executed validated " .. tool_type)
        finish(tool_result(request_id, tool_id, true, result))
    end)
end

local function post_tool_result(result_body, after_post)
    local payload = utils.format_json(result_body)
    local result_file = os.tmpname()
    local file, open_err = io.open(result_file, "w")
    if not file then
        msg.error("failed to create tool result file: " .. tostring(open_err))
        if after_post then
            after_post()
        end
        return
    end
    file:write(payload)
    file:close()

    mp.command_native_async({
        name = "subprocess",
        playback_only = false,
        capture_stdout = true,
        capture_stderr = true,
        args = helper_tool_result_argv(result_file),
    }, function(success, result, err)
        os.remove(result_file)
        if not success then
            msg.error("failed to post tool result: " .. tostring(err))
        elseif not result or result.status ~= 0 then
            msg.error("tool result helper failed: " .. tostring(result and result.stderr or "unknown"))
        end
        if after_post then
            after_post()
        end
    end)
end

resolve_active_approval = function(approved, reason)
    local approval = active_approval
    if not approval then
        return
    end
    active_approval = nil
    gui_remove_approval_bindings()
    local entry = gui_find_entry(approval.entry_id)
    if entry then
        entry.text = approval.text .. "\n\n" .. (approved and "Approved once." or (reason or "Denied."))
    end
    msg.info("request " .. approval.request_id .. " approval " .. (approved and "approved once" or "denied"))
    if request_state.id == approval.request_id then
        gui_set_progress(approved and "Approval granted; resuming agent…" or "Approval denied; resuming agent…",
            approval.request_id)
    end
    gui_render()
    approval.resolve(approved, reason)
end

show_approval = function(values)
    local provider = bounded_text(values.provider or "mpv-agent", 40)
    local kind = bounded_text(values.kind or "permission", 40)
    local title = bounded_text(values.title or "Permission required", 120)
    local summary = bounded_text(values.summary or "The agent requested additional access.", 500)
    local details = bounded_text(values.details or "", 2000)
    local text = title .. "\n" .. provider .. " · " .. kind .. "\n" .. summary
    if details ~= "" then
        text = text .. "\n\n" .. details
    end
    local entry_id = gui_append("approval", text, { request_id = values.request_id })
    active_approval = {
        id = tostring(values.id or ""),
        request_id = tostring(values.request_id or ""),
        title = title,
        summary = summary,
        details = details,
        text = text,
        entry_id = entry_id,
        choice = "deny",
        resolve = values.resolve or function() end,
    }
    gui_set_progress("Waiting for your approval…", values.request_id)
    if not gui.open then
        gui_open()
    end
    gui_install_approval_bindings()
    gui_render()
    msg.info("request " .. tostring(values.request_id) .. " waiting for " .. provider .. " " .. kind .. " approval")
end

local function show_approval_request(body, schedule_next)
    local approval = type(body.approval) == "table" and body.approval or {}
    show_approval({
        id = body.id,
        request_id = body.request_id,
        provider = approval.provider or "agent",
        kind = approval.kind or "permission",
        title = approval.title,
        summary = approval.summary,
        details = approval.details,
        resolve = function(approved)
            post_tool_result({
                request_id = tostring(body.request_id or ""),
                approval_id = tostring(body.id or ""),
                decision = approved and "approve" or "deny",
            }, schedule_next)
        end,
    })
end

local function report_tool_channel_failure(request_id, detail)
    local state = active_tool_requests[request_id]
    if not state or state.poll_interrupted then
        return
    end
    state.poll_interrupted = true
    local summary = bounded_text(tostring(detail or "unknown error"):gsub("%s+", " "), 360)
    gui_append("error", "Agent tool channel was interrupted and is retrying.\n" .. summary, {
        request_id = request_id,
    })
end

local function report_tool_channel_recovery(request_id)
    local state = active_tool_requests[request_id]
    if not state or not state.poll_interrupted then
        return
    end
    state.poll_interrupted = false
    gui_append("system", "Agent tool channel recovered.", { request_id = request_id })
end

local function poll_tool_request(request_id)
    if not active_tool_requests[request_id] then
        return
    end

    mp.command_native_async({
        name = "subprocess",
        playback_only = false,
        capture_stdout = true,
        capture_stderr = true,
        args = helper_tool_next_argv(request_id),
    }, function(success, result, err)
        if not active_tool_requests[request_id] then
            return
        end

        local function schedule_next(delay)
            if active_tool_requests[request_id] then
                mp.add_timeout(delay or 0.01, function()
                    poll_tool_request(request_id)
                end)
            end
        end

        if not success then
            msg.error("tool poll failed: " .. tostring(err))
            report_tool_channel_failure(request_id, err)
            schedule_next(0.25)
            return
        end
        if not result or result.status ~= 0 then
            local detail = result and result.stderr or "unknown"
            msg.error("tool poll helper failed: " .. tostring(detail))
            report_tool_channel_failure(request_id, detail)
            schedule_next(0.25)
            return
        end

        local body, parse_err = utils.parse_json(result.stdout or "")
        if not body then
            msg.error("invalid tool poll JSON: " .. tostring(parse_err))
            report_tool_channel_failure(request_id, "Invalid helper response: " .. tostring(parse_err))
            schedule_next(0.25)
            return
        end
        report_tool_channel_recovery(request_id)

        if body.type == "tool_call" then
            execute_tool_call(body, function(response)
                post_tool_result(response, schedule_next)
            end)
            return
        end

        if body.type == "agent_progress" then
            local progress = tostring(body.message or "working")
            msg.info("agent progress: " .. progress)
            if not request_state.stopping then
                gui_set_progress(progress, request_id)
            end
            schedule_next()
            return
        end


        if body.type == "approval_request" then
            show_approval_request(body, schedule_next)
            return
        end

        schedule_next()
    end)
end

local function run_helper(request, context)
    if not start_helper_server() then
        gui_request_finished("error", "Failed to start the mpv-agent helper.", request.request_id)
        return
    end

    local payload = utils.format_json(request)
    local request_file = os.tmpname()
    local file, open_err = io.open(request_file, "w")
    if not file then
        msg.error("failed to create request file: " .. tostring(open_err))
        gui_request_finished("error", "Failed to create the helper request file.", request.request_id)
        return
    end
    file:write(payload)
    file:close()

    local args = helper_client_argv(request_file)
    msg.debug("running helper client: " .. table.concat(args, " "))
    local command = {
        name = "subprocess",
        playback_only = false,
        capture_stdout = true,
        capture_stderr = true,
        args = args,
    }

    request_state.id = request.request_id
    request_state.stopping = false
    gui_set_progress("Starting agent…", request.request_id)
    gui_install_busy_bindings()
    start_request_status(request.request_id)
    msg.info("request " .. tostring(request.request_id) .. " dispatched to helper")
    active_tool_requests[request.request_id] = {
        action_count = 0,
        max_actions = configured_max_actions(),
    }
    poll_tool_request(request.request_id)

    local launched, launch_err = pcall(function()
        mp.command_native_async(command, function(success, result, err)
        active_tool_requests[request.request_id] = nil
        local request_finished = false
        local function finish_request_state()
            if request_finished then return end
            request_finished = true
            if request_state.id == request.request_id then
                request_state.id = nil
            end
            request_state.stopping = false
            gui_remove_busy_bindings()
            local elapsed = request_state.started_at and math.floor(mp.get_time() - request_state.started_at) or 0
            stop_request_status()
            msg.info("request " .. tostring(request.request_id) .. " completed after " .. tostring(elapsed) .. "s")
            active_tool_requests[request.request_id] = nil
            if active_approval and active_approval.request_id == request.request_id then
                local entry = gui_find_entry(active_approval.entry_id)
                if entry then
                    entry.text = active_approval.text .. "\n\nDenied because the request ended."
                end
                active_approval = nil
            end
            for key, _ in pairs(active_gui_tools) do
                if string.sub(key, 1, #request.request_id + 1) == request.request_id .. "|" then
                    active_gui_tools[key] = nil
                end
            end
            os.remove(request_file)
        end
        if not success then
            finish_request_state()
            msg.error("helper command failed: " .. tostring(err))
            gui_request_finished("error", "Helper request failed: " .. bounded_text(err, 240), request.request_id)
            return
        end

        if not result or result.status ~= 0 then
            finish_request_state()
            local status = result and result.status or "unknown"
            local stderr = result and result.stderr or ""
            msg.error("helper exited with status " .. tostring(status) .. ": " .. tostring(stderr))
            gui_request_finished("error", "Helper exited with status " .. tostring(status) .. ".", request.request_id)
            return
        end

        if result.stderr and result.stderr ~= "" then
            msg.warn("helper diagnostic: " .. tostring(result.stderr))
        end

        local plan, parse_err = utils.parse_json(result.stdout or "")
        if not plan then
            finish_request_state()
            msg.error("invalid helper JSON: " .. tostring(parse_err))
            gui_request_finished("error", "Helper returned invalid JSON: " .. bounded_text(parse_err, 200), request.request_id)
            return
        end

        local ok, validation_err = validate_plan(plan, context, request.request_id)
        if not ok then
            finish_request_state()
            msg.error("rejected plan: " .. tostring(validation_err))
            gui_request_finished("error", "Rejected helper response: " .. bounded_text(validation_err, 240), request.request_id)
            return
        end

        if plan.cancelled then
            finish_request_state()
            if plan.conversation_restarted then
                gui_append("system", "Agent runtime restarted — previous provider conversation is no longer active.", {
                    request_id = request.request_id,
                })
            end
            if plan.cancel_reason == "timeout" then
                gui_request_finished("error", plan.message or "Agent request timed out.", request.request_id)
            else
                gui_request_finished("system", plan.message or "Request cancelled.", request.request_id)
            end
            msg.info("request " .. tostring(request.request_id) .. " ended by " .. tostring(plan.cancel_reason))
            return
        end

        msg.debug("executing validated plan with " .. tostring(#plan.actions) .. " action(s)")
        local started, start_err = pcall(execute_plan, plan, request.request_id, function(executed, execution_err)
            finish_request_state()
            if not executed then
                msg.error("failed to execute validated plan: " .. tostring(execution_err))
                gui_request_finished("error", "Failed to execute the validated plan: " .. bounded_text(execution_err, 220), request.request_id)
                return
            end
            local message = plan.message or ""
            if plan.error then
                gui_remove_progress()
                gui_append("error", message, { request_id = request.request_id })
            else
                gui_request_finished("assistant", message, request.request_id)
            end
        end)
        if not started then
            finish_request_state()
            msg.error("failed to start validated plan execution: " .. tostring(start_err))
            gui_request_finished("error", "Failed to execute the validated plan: " .. bounded_text(start_err, 220), request.request_id)
        end
        end)
    end)
    if not launched then
        request_state.id = nil
        request_state.stopping = false
        gui_remove_busy_bindings()
        stop_request_status()
        active_tool_requests[request.request_id] = nil
        os.remove(request_file)
        msg.error("failed to launch helper client: " .. tostring(launch_err))
        gui_request_finished("error", "Failed to launch the helper client.", request.request_id)
    end
end

local function provider_backend_configured()
    return opts.backend == "codex" or opts.backend == "claude" or opts.backend == "opencode"
end

local function start_provider_initialization()
    if not provider_backend_configured() then
        return
    end
    if provider_init_in_progress or provider_init_complete then
        return
    end
    if not start_helper_server() then
        return
    end

    local request = {
        type = "warmup_request",
        request_id = "warmup-" .. next_request_id(),
        context = context_snapshot(),
        options = config_snapshot(),
    }
    local request_file = os.tmpname()
    local file, open_err = io.open(request_file, "w")
    if not file then
        msg.error("failed to create warmup request file: " .. tostring(open_err))
        return
    end
    file:write(utils.format_json(request))
    file:close()

    local args = helper_warmup_argv(request_file)
    provider_init_in_progress = true
    msg.info("starting provider runtime and conversation warmup")
    local launched, launch_err = pcall(function()
        mp.command_native_async({
            name = "subprocess",
            playback_only = false,
            capture_stdout = true,
            capture_stderr = true,
            args = args,
        }, function(success, result, err)
            provider_init_in_progress = false
            os.remove(request_file)
            if not success or not result or result.status ~= 0 then
                local diagnostic = err or (result and result.stderr) or "unknown error"
                msg.warn("agent warmup failed: " .. tostring(diagnostic))
                return
            end
            provider_init_complete = true
            msg.info("agent warmup completed")
        end)
    end)
    if not launched then
        provider_init_in_progress = false
        os.remove(request_file)
        msg.warn("failed to launch agent warmup: " .. tostring(launch_err))
    end
end

local function shutdown_helper_server()
    stop_request_status()
    if not helper_server_started then
        os.remove(session_file)
        return
    end

    local args = helper_base_argv()
    args[#args + 1] = "--shutdown"
    args[#args + 1] = "--session-file"
    args[#args + 1] = session_file

    msg.debug("shutting down helper server")
    local ok, result = pcall(mp.command_native, {
        name = "subprocess",
        playback_only = false,
        capture_stdout = true,
        capture_stderr = true,
        args = args,
    })
    if not ok or (result and result.status and result.status ~= 0) then
        msg.error("failed to shut down helper server")
    end
    helper_server_started = false
    os.remove(session_file)
end

local function normalize_prompt(...)
    local args = { ... }
    if #args == 1 then
        return args[1]
    end
    local parts = {}
    for _, value in ipairs(args) do
        parts[#parts + 1] = tostring(value)
    end
    return table.concat(parts, " ")
end

submit_prompt = function(prompt)
    if not enabled() then
        return
    end
    gui_open()
    if request_state.id then
        msg.debug("rejected prompt while request " .. tostring(request_state.id) .. " is active")
        gui_set_notice("Request already running")
        return
    end
    msg.debug("received prompt: " .. tostring(prompt))
    if type(prompt) ~= "string" or trim(prompt) == "" then
        gui_set_notice("Enter a request")
        return
    end

    gui.preserve_scroll = false
    gui.scroll = 0
    gui.new_activity = false
    gui_set_selected(nil)
    local request_id = next_request_id()
    gui_append("user", prompt, { request_id = request_id })
    local context = context_snapshot()
    local request = {
        type = "user_request",
        request_id = request_id,
        prompt = prompt,
        context = context,
        options = config_snapshot(),
        allowed_actions = allowed_actions,
    }

    run_helper(request, context)
end

local function ask(...)
    submit_prompt(normalize_prompt(...))
end

local function prompt_user()
    if gui.open then
        msg.debug("hiding prompt")
        gui_close()
    else
        msg.debug("opening prompt")
        gui_open()
    end
end

if enabled() then
    mp.register_script_message("ask", ask)
    mp.register_script_message("mpv-agent-ask", ask)
    mp.register_script_message("mpv-agent-cancel", cancel_active_request)
    mp.add_key_binding(shortcut_enabled(opts.key_toggle) and opts.key_toggle or nil, "prompt", prompt_user)
    pcall(mp.set_property_native, "user-data/mpv-agent/gui-open", false)
    mp.observe_property("osd-dimensions", "native", function()
        gui_render()
    end)
    mp.observe_property("user-data/osc/margins", "native", function()
        gui_render()
    end)

    start_helper_server()

    mp.register_event("file-loaded", function()
        start_provider_initialization()
    end)

    mp.register_event("shutdown", function()
        gui_close()
        shutdown_helper_server()
    end)
end
