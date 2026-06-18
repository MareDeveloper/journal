import { Component } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { Navbar } from '../navbar/navbar';

@Component({
  selector: 'app-discipline',
  standalone: true,
  imports: [CommonModule, RouterModule, Navbar],
  templateUrl: './discipline.html',
  styleUrl: './discipline.scss',
})
export class Discipline {

}
