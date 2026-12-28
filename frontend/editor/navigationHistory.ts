export interface NavigationLocation {
  path: string;
  groupId?: string;
  line: number;
  column: number;
}

const MAX_LOCATIONS = 100;

export class NavigationHistory {
  private locations: NavigationLocation[] = [];
  private index = -1;

  get canGoBack() {
    return this.index > 0;
  }

  get canGoForward() {
    return this.index >= 0 && this.index < this.locations.length - 1;
  }

  record(location: NavigationLocation) {
    const current = this.locations[this.index];
    if (
      current?.path === location.path &&
      current.groupId === location.groupId &&
      current.line === location.line &&
      current.column === location.column
    ) {
      return;
    }
    this.locations.splice(this.index + 1);
    this.locations.push({ ...location });
    if (this.locations.length > MAX_LOCATIONS) {
      this.locations.shift();
    }
    this.index = this.locations.length - 1;
  }

  back() {
    if (!this.canGoBack) return;
    return { ...this.locations[--this.index] };
  }

  forward() {
    if (!this.canGoForward) return;
    return { ...this.locations[++this.index] };
  }

  current() {
    const location = this.locations[this.index];
    return location ? { ...location } : undefined;
  }
}
