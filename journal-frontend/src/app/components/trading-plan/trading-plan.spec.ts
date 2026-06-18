import { ComponentFixture, TestBed } from '@angular/core/testing';

import { TradingPlan } from './trading-plan';

describe('TradingPlan', () => {
  let component: TradingPlan;
  let fixture: ComponentFixture<TradingPlan>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TradingPlan]
    })
    .compileComponents();

    fixture = TestBed.createComponent(TradingPlan);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
