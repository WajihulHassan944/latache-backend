import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import { REPORTABLE_ONBOARDING_STEPS, type TaskerOnboardingStep } from '../onboarding-progress.util';

export class OnboardingProgressDto {
  @ApiProperty({ enum: REPORTABLE_ONBOARDING_STEPS, example: 'identity', description: 'Wizard step the Tasker just opened.' })
  @IsIn(REPORTABLE_ONBOARDING_STEPS as string[])
  step!: TaskerOnboardingStep;
}
