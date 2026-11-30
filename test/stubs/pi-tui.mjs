// Enough of Pi's TUI components for the tests to read what the card renderer builds.
export class Box {
	constructor(paddingX, paddingY, background) {
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.background = background;
		this.children = [];
	}
	addChild(child) {
		this.children.push(child);
	}
}

export class Text {
	constructor(text, paddingX, paddingY) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
	}
}
