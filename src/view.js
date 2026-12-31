// Client view state: camera position / zoom / follow and the drawing toggles
// (forces, field). Moved out of map.js so the simulation world carries no
// camera. The renderer reads it; controls.js, touch and scenario view hints
// change it.
// Camera follow point for a client's own boats ({ x, y } each): the boat
// itself, or the geometric midpoint of two or more; null without any.
export function cameraTarget(boats) {
  if (!boats || boats.length === 0) return null;
  if (boats.length === 1) return boats[0];
  let x = 0, y = 0;
  for (const b of boats) { x += b.x; y += b.y; }
  return { x: x / boats.length, y: y / boats.length };
}

export class View {
  constructor() {
    this.show_forces = false;
    this.show_refinement = false;
    this.show_row_outline = false;
    this.show_row_lines = true;
    this.show_boat_names = true;
    // Preferences "Mark wind": per-mark measured wind overlay (scene-build.js markWindGuides).
    this.show_mark_wind = false;
    this.mark_names = false;
    // Dev TOML gust_outlines: pale cyan 1σ ellipse around each live gust column (off by default).
    this.gust_outlines = false;
    this.show_fields = false;
    this.show_ladder = true;
    this.bot_aim_point = false;
    // Drawn-layline half-angle corrections (degrees). Dev TOML only.
    this.layline_upwind_corr_deg = 0;
    this.layline_downwind_corr_deg = 0;

    this.camera_follow_target = undefined;
    this.camera_follow = false;
    this.camera_zoom = 30;
    this.camera_zoom_max = 70;
    this.camera_zoom_min = 10;

    this.camera_position_x = 0;
    this.camera_position_y = 0;

    this.camera_position_x_max = 30;
    this.camera_position_x_min = -30;

    this.camera_position_y_max = 30;
    this.camera_position_y_min = -30;
  }

  set_camera_follow_target(obj) {
    this.camera_follow_target = obj;
  }

  _clamp() {
    if (this.camera_position_x > this.camera_position_x_max) this.camera_position_x = this.camera_position_x_max;
    if (this.camera_position_y > this.camera_position_y_max) this.camera_position_y = this.camera_position_y_max;
    if (this.camera_position_x < this.camera_position_x_min) this.camera_position_x = this.camera_position_x_min;
    if (this.camera_position_y < this.camera_position_y_min) this.camera_position_y = this.camera_position_y_min;
  }

  // Follow the target (boat 0) when camera follow is on. Was Map.physics_model_step.
  update() {
    if (this.camera_follow === true && this.camera_follow_target !== undefined) {
      this.camera_position_x = this.camera_follow_target.x;
      this.camera_position_y = this.camera_follow_target.y;
      this._clamp();
    }
  }

  input_show_fields(e) { this.show_fields = e; }
  input_show_ladder(e) { this.show_ladder = !!e; }
  input_bot_aim_point(e) { this.bot_aim_point = !!e; }
  input_layline_corr(up, down) {
    this.layline_upwind_corr_deg = Number.isFinite(up) ? up : 0;
    this.layline_downwind_corr_deg = Number.isFinite(down) ? down : 0;
  }
  input_show_forces(e) { this.show_forces = e; }
  input_show_refinement(e) { this.show_refinement = !!e; }
  input_show_row_outline(e) { this.show_row_outline = !!e; }
  input_show_row_lines(e) { this.show_row_lines = !!e; }
  input_show_boat_names(e) { this.show_boat_names = !!e; }
  input_show_mark_wind(e) { this.show_mark_wind = !!e; }
  input_mark_names(e) { this.mark_names = !!e; }
  input_gust_outlines(e) { this.gust_outlines = !!e; }
  input_camera_follow(e) { this.camera_follow = e; }

  input_camera_zoom_relative(e) {
    this.camera_zoom += e * Math.max(1, (this.camera_zoom - 15) / 15);
    if (this.camera_zoom > this.camera_zoom_max) this.camera_zoom = this.camera_zoom_max;
    if (this.camera_zoom < this.camera_zoom_min) this.camera_zoom = this.camera_zoom_min;
  }

  input_camera_move_relative(dx, dy) {
    this.camera_position_x += dx;
    this.camera_position_y += dy;
    this._clamp();
  }
}
