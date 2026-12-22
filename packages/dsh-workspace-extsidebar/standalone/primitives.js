/*
 * Standalone UI primitives (L2 Phase 2).
 *
 * Replacements for the three DSH primitives the fourth-column UI used:
 *   Button  -- { variant, size, disabled, onClick, children, ...aria }
 *   Tooltip -- { label, shortcutKeys, side, delayMs, children }
 *   Switch  -- { checked, disabled, label, onChange }
 *
 * No DSH module loader / slot / theme dependency: only vendored React.
 */
(function () {
  "use strict";

  var React = window.React;
  if (!React || typeof React.createElement !== "function") {
    window.WsrPrimitives = null;
    return;
  }
  var h = React.createElement;
  var useState = React.useState;
  var useRef = React.useRef;
  var useEffect = React.useEffect;

  var BUTTON_RESERVED = {
    variant: true,
    size: true,
    children: true,
  };

  function Button(props) {
    var rest = {};
    for (var key in props) {
      if (Object.prototype.hasOwnProperty.call(props, key) && BUTTON_RESERVED[key] !== true) {
        rest[key] = props[key];
      }
    }
    var variant = props.variant === "primary" || props.variant === "danger" || props.variant === "subtle"
      ? props.variant
      : props.variant === "ghost"
        ? "ghost"
        : "default";
    var size = props.size === "sm" ? "sm" : "md";
    rest.type = props.type || "button";
    rest.className = [
      "wsr-btn",
      "wsr-btn-" + variant,
      "wsr-btn-" + size,
      typeof props.className === "string" && props.className !== "" ? props.className : "",
    ].filter(Boolean).join(" ");
    return h("button", rest, props.children);
  }

  var tooltipSeq = 0;

  function normalizeShortcutKeys(keys) {
    if (keys === null || keys === undefined) return "";
    if (Array.isArray(keys)) return keys.filter(function (item) { return typeof item === "string" && item !== ""; }).join("+");
    return typeof keys === "string" ? keys : "";
  }

  function Tooltip(props) {
    var idRef = useRef(null);
    if (idRef.current === null) {
      tooltipSeq += 1;
      idRef.current = "wsr-tip-" + String(tooltipSeq);
    }
    var state = useState(false);
    var open = state[0];
    var setOpen = state[1];
    var timerRef = useRef(null);
    var delayMs = typeof props.delayMs === "number" && props.delayMs >= 0 ? props.delayMs : 300;
    var side = props.side === "bottom" || props.side === "left" || props.side === "right" ? props.side : "top";

    function clearTimer() {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }
    function show(immediate) {
      clearTimer();
      if (immediate === true || delayMs === 0) {
        setOpen(true);
        return;
      }
      timerRef.current = window.setTimeout(function () {
        timerRef.current = null;
        setOpen(true);
      }, delayMs);
    }
    function hide() {
      clearTimer();
      setOpen(false);
    }
    useEffect(function () {
      return function () {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      };
    }, []);

    var label = typeof props.label === "string" ? props.label : "";
    var keys = normalizeShortcutKeys(props.shortcutKeys);
    return h(
      "span",
      {
        className: "wsr-tipWrap",
        onMouseEnter: function () { show(false); },
        onMouseLeave: hide,
        onFocus: function () { show(true); },
        onBlur: hide,
      },
      props.children,
      open && (label !== "" || keys !== "")
        ? h(
            "span",
            {
              id: idRef.current,
              role: "tooltip",
              className: "wsr-tip wsr-tip-" + side,
            },
            label !== "" ? h("span", { className: "wsr-tipLabel" }, label) : null,
            keys !== "" ? h("kbd", { className: "wsr-tipKeys" }, keys) : null,
          )
        : null,
    );
  }

  function Switch(props) {
    var checked = props.checked === true;
    var disabled = props.disabled === true;
    return h(
      "button",
      {
        type: "button",
        role: "switch",
        className: "wsr-switch",
        "aria-checked": checked ? "true" : "false",
        "aria-label": typeof props.label === "string" && props.label !== "" ? props.label : undefined,
        disabled: disabled,
        "data-checked": checked ? "true" : "false",
        onClick: function (event) {
          if (typeof props.onClick === "function") props.onClick(event);
          if (disabled) return;
          if (typeof props.onChange === "function") props.onChange(!checked);
        },
      },
      h("span", { className: "wsr-switchThumb", "aria-hidden": "true" }),
    );
  }

  window.WsrPrimitives = {
    Button: Button,
    Tooltip: Tooltip,
    Switch: Switch,
  };
})();
