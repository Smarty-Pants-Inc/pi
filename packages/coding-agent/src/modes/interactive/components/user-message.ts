import { Container, Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import type { MarkdownTransformer, UserMessageRenderer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

interface UserMessageComponentOptions {
	messageId?: string;
	renderer?: UserMessageRenderer;
	timestamp?: number;
	/** Native transcript separation; custom renderers own their spacing. */
	leadingSpacer?: boolean;
}

/**
 * Component that renders a user message
 */
export class UserMessageComponent extends Container {
	private text: string;
	private markdownTheme: MarkdownTheme;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private options: UserMessageComponentOptions;
	private rendererTimestamp: number;
	private customRendered = false;
	private timestamp?: string;
	private zoneLines?: { source: readonly string[]; lines: string[] };

	constructor(
		text: string,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageIdOrOptions: string | UserMessageComponentOptions = {},
		timestamp?: string,
	) {
		super();
		this.text = text;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.options = typeof messageIdOrOptions === "string" ? { messageId: messageIdOrOptions } : messageIdOrOptions;
		this.rendererTimestamp = this.options.timestamp ?? Date.now();
		this.timestamp = timestamp;
		this.rebuild();
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		this.rebuild();
	}

	override invalidate(): void {
		super.invalidate();
		this.rebuild();
	}

	private rebuild(useRenderer = true): void {
		this.clear();
		this.customRendered = false;
		if (useRenderer && this.options.renderer) {
			try {
				const component = this.options.renderer(
					this.text,
					{ outputPad: this.outputPad, timestamp: this.rendererTimestamp },
					theme,
				);
				if (component) {
					this.customRendered = true;
					this.addChild(component);
					return;
				}
			} catch {
				// Fall through to native rendering, as with custom-message renderers.
			}
		}
		// The Markdown pads and colors its own background: a Box around it would keep a second full-width copy of every
		// line, with identical output.
		this.addChild(
			new Markdown(
				this.text,
				this.outputPad,
				1,
				this.markdownTheme,
				{
					color: (content: string) => theme.fg("userMessageText", content),
					bgColor: (content: string) => theme.bg("userMessageBg", content),
				},
				{
					preserveOrderedListMarkers: true,
					preserveBackslashEscapes: true,
					transform: createMarkdownTransform(
						"user",
						() => false,
						this.markdownTransformers,
						this.options.messageId,
						this.timestamp,
					),
				},
			),
		);
	}

	override render(width: number): readonly string[] {
		let lines = super.render(width);
		if (this.customRendered && lines.length === 0) {
			// Empty custom output must not hide the user message or leave an orphan prompt zone.
			this.rebuild(false);
			lines = super.render(width);
		}
		if (lines.length === 0) {
			return lines;
		}

		// Container output is shared across frames; copy it once per change instead of mutating it.
		if (this.zoneLines?.source !== lines) {
			const zoned = [...lines];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			const last = zoned.length - 1;
			if (this.customRendered) {
				// Close after all custom content, including when start and end share one row.
				zoned[last] += OSC133_ZONE_END + OSC133_ZONE_FINAL;
			} else {
				// Keep native closing markers before the bottom-padding row.
				zoned[last] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[last];
				if (this.options.leadingSpacer) zoned.unshift("");
			}
			this.zoneLines = { source: lines, lines: zoned };
		}
		return this.zoneLines.lines;
	}
}
