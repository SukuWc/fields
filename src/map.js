import planck from 'planck-js';
import { World } from 'planck-js'
import './planck-det.js';
import { meanAngleDeg } from './utils.js';
import { WALL_CATEGORY } from './finish-ghost.js';
import { DMath } from './det-math.js';
import { BOAT_WIND_RING_N } from './wind.js';
import { BOAT_WIND_RING_R } from './wind.js';
import { ConstantWind } from './wind.js';
import { FluidWind } from './wind.js';
import { ringWindSample } from './wind.js';
import { windSample } from './wind.js';

let pl = planck, Vec2 = pl.Vec2;



export class Map{
	constructor(width, height, direction, speed, boltzmann, fluidWind, constantWind){
	
		this.bm = boltzmann
		// Active wind source. Boats only call get_wind(); setDevMode swaps this.
		// Callers that only pass the lattice (the headless checks) still sample
		// the fluid. main.js passes the two providers explicitly.
		this.fluidWind = fluidWind || new FluidWind(boltzmann)
		this.constantWind = constantWind || new ConstantWind(direction, speed)
		this.wind = this.fluidWind
		this.devMode = false
		this.world = undefined
	

		this.width = width
		this.height = height

		this.wind_direction = direction;  
		this.wind_speed = speed;
	
		// Camera and view flags live in the client's View (view.js).
	}
	
	physics_model_init(){

		this.world =  new World(Vec2(0, 0));
	  
		let ground = this.world.createBody(Vec2(0.0, 0.0));
	  
		// Walls have their own collision category so finish ghosts
		// (finish-ghost.js) still bounce off them but pass through boats and marks.
		let wallFD = {
		  density: 0.0,
		  restitution: 0.4,
		  filterCategoryBits: WALL_CATEGORY,
		};

	  
		// Left vertical
		ground.createFixture(pl.Edge(Vec2(-this.width/2+2, -this.height/2+2), Vec2(-this.width/2+2, this.height/2-2)), wallFD);
	  
		// Right vertical
		ground.createFixture(pl.Edge(Vec2(this.width/2-2, -this.height/2+2), Vec2(this.width/2-2, this.height/2-2)), wallFD);
	  
		// Top horizontal
		ground.createFixture(pl.Edge(Vec2(-this.width/2+2, this.height/2-2), Vec2(this.width/2-2, this.height/2-2)), wallFD);
	  
		// Bottom horizontal
		ground.createFixture(pl.Edge(Vec2(-this.width/2+2, -this.height/2+2), Vec2(this.width/2-2, -this.height/2+2)), wallFD);

		

	}

	// Single wind seam. Returns { speed, direction, vx, vy } from the active provider.
	get_wind(x, y){
		return this.wind.getWind(x, y)
	}

	// Boat true wind: mean vector of a 1 m, 20-point ring (wind.js ringWindSample).
	get_wind_ring(x, y, r = BOAT_WIND_RING_R, n = BOAT_WIND_RING_N){
		if (this.wind && typeof this.wind.getWindBatch === 'function') {
			const coords = new Float64Array(n * 2);
			for (let i = 0; i < n; i++) {
				const a = 2 * Math.PI * i / n;
				coords[2 * i] = x + r * DMath.cos(a);
				coords[2 * i + 1] = y + r * DMath.sin(a);
			}
			const samples = this.wind.getWindBatch(coords, n);
			let sx = 0, sy = 0, k = 0, first = null, same = true;
			for (let i = 0; i < n; i++) {
				const w = samples[i];
				if (!w || !Number.isFinite(w.vx) || !Number.isFinite(w.vy)) continue;
				if (first === null) first = w;
				else if (w.vx !== first.vx || w.vy !== first.vy) same = false;
				sx += w.vx; sy += w.vy; k++;
			}
			if (!k) return null;
			return same ? windSample(first.vx, first.vy) : windSample(sx / k, sy / k);
		}
		return ringWindSample((px, py) => this.wind.getWind(px, py), x, y, r, n)
	}

	// Replace the active provider without changing dev mode. setDevMode resets
	// the provider to the built-in constant or fluid wind.
	setWindProvider(provider){
		this.wind = provider
	}

	// Dev mode: boats read ConstantWind, and the physics loop skips the fluid sim.
	setDevMode(enabled){
		this.devMode = !!enabled
		this.wind = this.devMode ? this.constantWind : this.fluidWind
	}
}
