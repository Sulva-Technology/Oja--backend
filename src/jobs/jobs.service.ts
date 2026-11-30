import { Injectable, NotFoundException } from '@nestjs/common';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';

export interface JobApplication {
  id: string;
  jobId: string;
  workerId: string;
  workerName: string;
  workerEmail?: string;
  message: string;
  proposedBudget?: number;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
}

export interface PostedJob {
  id: string;
  buyerId: string;
  buyerName: string;
  title: string;
  category: string;
  location: string;
  budget?: number;
  scheduledDate?: string;
  description?: string;
  status: 'open' | 'assigned' | 'closed';
  applications: JobApplication[];
  createdAt: string;
}

@Injectable()
export class JobsService {
  private readonly dataFile = join(process.cwd(), 'jobs-data.json');
  private jobs: PostedJob[] = [];

  constructor() {
    this.load();
  }

  private load() {
    try {
      if (existsSync(this.dataFile)) {
        const raw = readFileSync(this.dataFile, 'utf-8');
        this.jobs = JSON.parse(raw);
      }
    } catch {
      this.jobs = [];
    }
  }

  private save() {
    try {
      writeFileSync(this.dataFile, JSON.stringify(this.jobs, null, 2), 'utf-8');
    } catch {
      // Ignore write errors in read-only environments
    }
  }

  create(payload: {
    buyerId?: string;
    buyerName?: string;
    title: string;
    category: string;
    location: string;
    budget?: number;
    scheduledDate?: string;
    description?: string;
  }): PostedJob {
    const job: PostedJob = {
      id: randomUUID(),
      buyerId: payload.buyerId || 'buyer-guest',
      buyerName: payload.buyerName || 'Marketplace Buyer',
      title: payload.title,
      category: payload.category,
      location: payload.location,
      budget: payload.budget,
      scheduledDate: payload.scheduledDate,
      description: payload.description,
      status: 'open',
      applications: [],
      createdAt: new Date().toISOString(),
    };
    this.jobs.unshift(job);
    this.save();
    return job;
  }

  findAllOpen(): PostedJob[] {
    return this.jobs.filter((j) => j.status === 'open');
  }

  findByBuyer(buyerId?: string): PostedJob[] {
    if (!buyerId || buyerId === 'all') {
      return this.jobs;
    }
    return this.jobs.filter((j) => j.buyerId === buyerId || j.buyerId === 'buyer-guest');
  }

  apply(
    jobId: string,
    payload: {
      workerId?: string;
      workerName: string;
      workerEmail?: string;
      message: string;
      proposedBudget?: number;
    },
  ): JobApplication {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) {
      throw new NotFoundException(`Job ${jobId} not found`);
    }
    const application: JobApplication = {
      id: randomUUID(),
      jobId,
      workerId: payload.workerId || `worker-${Date.now()}`,
      workerName: payload.workerName,
      workerEmail: payload.workerEmail,
      message: payload.message,
      proposedBudget: payload.proposedBudget,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    job.applications.unshift(application);
    this.save();
    return application;
  }

  updateApplicationStatus(
    jobId: string,
    applicationId: string,
    status: 'accepted' | 'rejected',
  ): JobApplication {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) {
      throw new NotFoundException(`Job ${jobId} not found`);
    }
    const app = job.applications.find((a) => a.id === applicationId);
    if (!app) {
      throw new NotFoundException(`Application ${applicationId} not found`);
    }
    app.status = status;
    if (status === 'accepted') {
      job.status = 'assigned';
    }
    this.save();
    return app;
  }
}
